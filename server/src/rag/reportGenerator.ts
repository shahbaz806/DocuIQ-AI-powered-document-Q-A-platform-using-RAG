import { z } from 'zod'
import { Types } from 'mongoose'
import { ChunkModel } from '../models/Chunk.js'
import { DocumentModel } from '../models/Document.js'
import { ReportModel, type ReportTemplate } from '../models/Report.js'
import { CitationVerificationError } from './answer.js'
import { getLlmProvider, isRateLimitError } from './provider.js'
import { computeChunksFingerprint, groupChunksIntoBatches } from './summarizer.js'
import type { LlmProvider, SourceRef } from './types.js'

export const REPORT_STALE_PROCESSING_MS = 5 * 60 * 1000
export const MAX_REPORT_DOCUMENTS = 5
export const MAX_CHUNKS_PER_DOC = 60
export const MAX_REPORT_BATCH_CHARS = 12_000
export const MAX_TOTAL_REPORT_CHARS = 120_000
const SNIPPET_LENGTH = 200

export const ReportOutputSchema = z.object({
  executiveSummary: z.string().trim().min(1),
  keyFindings: z
    .array(
      z.object({
        finding: z.string().trim().min(1),
        detail: z.string().trim().min(1),
        chunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .max(12)
    .default([]),
  observations: z
    .array(
      z.object({
        observation: z.string().trim().min(1),
        detail: z.string().trim().min(1),
        chunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .max(12)
    .default([]),
  sections: z
    .array(
      z.object({
        heading: z.string().trim().min(1),
        content: z.string().trim().min(1),
        chunkIds: z.array(z.string().trim().min(1)).default([]),
      }),
    )
    .max(8)
    .default([]),
  limitations: z.array(z.string().trim().min(1)).default([]),
})

export type RawReportOutput = z.infer<typeof ReportOutputSchema>

const BatchFactsSchema = z.object({
  facts: z
    .array(
      z.object({
        topic: z.string().trim().min(1),
        statement: z.string().trim().min(1),
        chunkId: z.string().trim().min(1),
      }),
    )
    .default([]),
})

export type ReportChunkRecord = {
  _id: unknown
  documentId: unknown
  content: string
  position: number
  pageNumber?: number | null
  pageEnd?: number | null
}

export type DocumentChunkSet = {
  id: string
  filename: string
  chunks: ReportChunkRecord[]
}

export type AllocatedReportInput = {
  allocatedDocs: DocumentChunkSet[]
  totalChars: number
  limitations: string[]
}

/**
 * Water-filling fair budget allocation across 1..5 selected documents.
 * Strictly enforces MAX_CHUNKS_PER_DOC and MAX_TOTAL_REPORT_CHARS, including
 * slicing an oversized first chunk so the total budget is never exceeded.
 */
export function allocateDocumentBudgets(
  docs: DocumentChunkSet[],
  maxTotalChars = MAX_TOTAL_REPORT_CHARS,
  maxChunksPerDoc = MAX_CHUNKS_PER_DOC,
): AllocatedReportInput {
  const limitations: string[] = []
  const capped = docs.map((doc) => {
    const ordered = [...doc.chunks].sort((a, b) => a.position - b.position)
    const limited = ordered.slice(0, maxChunksPerDoc)
    const chunkCountTruncated = ordered.length > maxChunksPerDoc
    const totalLen = limited.reduce((sum, c) => sum + c.content.length, 0)
    return { doc, chunks: limited, totalLen, chunkCountTruncated, originalLen: ordered.reduce((sum, c) => sum + c.content.length, 0) }
  })

  // Sort ascending by length (tie-break by documentId) so smaller documents
  // keep 100% of their text and donate unused budget to larger documents.
  const sorted = [...capped].sort((a, b) => a.totalLen - b.totalLen || a.doc.id.localeCompare(b.doc.id))
  const budgets = new Map<string, number>()
  let remainingBudget = Math.max(0, maxTotalChars)

  for (let i = 0; i < sorted.length; i += 1) {
    const remainingDocs = sorted.length - i
    const fairShare = Math.floor(remainingBudget / remainingDocs)
    const alloc = Math.min(sorted[i].totalLen, fairShare)
    budgets.set(sorted[i].doc.id, alloc)
    remainingBudget -= alloc
  }

  const allocatedDocs: DocumentChunkSet[] = []
  let totalChars = 0

  for (const item of capped) {
    const budget = budgets.get(item.doc.id) ?? 0
    let used = 0
    const selected: ReportChunkRecord[] = []
    let truncatedFirstChunk = false
    let truncatedLaterChunks = false

    for (let idx = 0; idx < item.chunks.length; idx += 1) {
      const chunk = item.chunks[idx]
      const left = budget - used
      if (left <= 0) {
        truncatedLaterChunks = true
        break
      }

      if (chunk.content.length <= left) {
        selected.push(chunk)
        used += chunk.content.length
      } else if (idx === 0) {
        selected.push({ ...chunk, content: chunk.content.slice(0, left) })
        used += left
        truncatedFirstChunk = true
        break
      } else {
        truncatedLaterChunks = true
        break
      }
    }

    totalChars += used
    allocatedDocs.push({ id: item.doc.id, filename: item.doc.filename, chunks: selected })

    if (truncatedFirstChunk) {
      limitations.push(
        `First chunk of "${item.doc.filename}" was truncated to ${used} characters to fit the report budget.`,
      )
    } else if (item.chunkCountTruncated || truncatedLaterChunks) {
      limitations.push(
        `Input from "${item.doc.filename}" was truncated to fit the report budget (${used} of ${item.originalLen} characters used).`,
      )
    }
  }

  return { allocatedDocs, totalChars, limitations }
}

function stripJsonFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
}

export function parseReportJson(raw: string): RawReportOutput {
  return ReportOutputSchema.parse(JSON.parse(stripJsonFences(raw)))
}

function formatSnippet(content: string): string {
  return content.length > SNIPPET_LENGTH ? `${content.slice(0, SNIPPET_LENGTH)}...` : content
}

const TEMPLATE_GUIDANCE: Record<ReportTemplate, string> = {
  executive: 'Focus on executive takeaways, strategic impact, key decisions, and concise sections.',
  analysis: 'Focus on structured analytical findings, comparisons, patterns, and detailed supporting evidence.',
  compliance: 'Focus on obligations, policies, deadlines, conditions, risks, and gaps evidenced in the sources.',
  custom: 'Tailor the report structure closely to the user focus area while remaining strictly grounded.',
}

function formatPromptChunks(docs: DocumentChunkSet[]): string {
  return docs
    .map((doc) => {
      const body = doc.chunks
        .map((c) => {
          const page = typeof c.pageNumber === 'number' ? ` page=${c.pageNumber}` : ''
          return `[chunkId=${String(c._id)} doc="${doc.filename}"${page}]\n${c.content}`
        })
        .join('\n\n')
      return `--- Document: ${doc.filename} ---\n${body}`
    })
    .join('\n\n')
}

function buildDirectReportPrompt(
  title: string,
  template: ReportTemplate,
  docs: DocumentChunkSet[],
  focus?: string | null,
): string {
  return [
    `Generate a strictly source-grounded structured report titled "${title}".`,
    `Template: ${template}. ${TEMPLATE_GUIDANCE[template]}`,
    focus ? `User focus: ${focus}` : '',
    '',
    'Strict grounding rules:',
    '1. Use ONLY facts explicitly stated in the provided chunks. Never invent facts, numbers, dates, or quotes.',
    '2. Cite ONLY the exact chunkId values shown in brackets in "chunkIds". Do NOT invent filenames or page numbers.',
    '3. Include at least one verified chunkId for every keyFinding and observation.',
    '4. Record any uncertainty, missing data, or unverified points in "limitations".',
    '5. Limits: max 12 keyFindings, max 12 observations, max 8 sections.',
    '6. Return ONLY valid JSON matching:',
    '{',
    '  "executiveSummary": "string",',
    '  "keyFindings": [{ "finding": "string", "detail": "string", "chunkIds": ["id"] }],',
    '  "observations": [{ "observation": "string", "detail": "string", "chunkIds": ["id"] }],',
    '  "sections": [{ "heading": "string", "content": "string", "chunkIds": ["id"] }],',
    '  "limitations": ["string"]',
    '}',
    '',
    formatPromptChunks(docs),
  ].filter(Boolean).join('\n')
}

function buildFactExtractionPrompt(filename: string, chunks: ReportChunkRecord[]): string {
  const body = chunks
    .map((c) => `[chunkId=${String(c._id)}]\n${c.content}`)
    .join('\n\n')
  return [
    `Extract key verifiable facts from "${filename}" for a structured report.`,
    'Rules: Use ONLY facts in the excerpt. Include the exact chunkId. Return ONLY valid JSON:',
    '{ "facts": [{ "topic": "string", "statement": "string", "chunkId": "id" }] }',
    '',
    body,
  ].join('\n')
}

function buildReduceReportPrompt(
  title: string,
  template: ReportTemplate,
  facts: Array<{ filename: string; topic: string; statement: string; chunkId: string }>,
  focus?: string | null,
): string {
  return [
    `Synthesize a strictly source-grounded structured report titled "${title}" from the extracted facts below.`,
    `Template: ${template}. ${TEMPLATE_GUIDANCE[template]}`,
    focus ? `User focus: ${focus}` : '',
    '',
    'Strict grounding rules:',
    '1. Use ONLY the extracted facts below. Never invent facts, numbers, dates, or chunkIds.',
    '2. Include exact chunkIds from the facts in "chunkIds" for every keyFinding, observation, and section.',
    '3. Record any uncertainty or missing evidence in "limitations".',
    '4. Limits: max 12 keyFindings, max 12 observations, max 8 sections.',
    '5. Return ONLY valid JSON matching:',
    '{',
    '  "executiveSummary": "string",',
    '  "keyFindings": [{ "finding": "string", "detail": "string", "chunkIds": ["id"] }],',
    '  "observations": [{ "observation": "string", "detail": "string", "chunkIds": ["id"] }],',
    '  "sections": [{ "heading": "string", "content": "string", "chunkIds": ["id"] }],',
    '  "limitations": ["string"]',
    '}',
    '',
    `Extracted facts JSON: ${JSON.stringify(facts)}`,
  ].filter(Boolean).join('\n')
}

function fitFactPromptToBudget(
  filename: string,
  batch: ReportChunkRecord[],
  maxPromptChars: number,
): string {
  const prompt = buildFactExtractionPrompt(filename, batch)
  if (prompt.length <= maxPromptChars) return prompt

  const overhead = buildFactExtractionPrompt(filename, [{ _id: batch[0]?._id ?? '', documentId: batch[0]?.documentId ?? '', content: '', position: 0 }]).length
  const available = Math.max(0, maxPromptChars - overhead)
  const truncatedBatch: ReportChunkRecord[] = []
  let used = 0
  for (const chunk of batch) {
    const labelLen = `[chunkId=${String(chunk._id)}]\n`.length + (truncatedBatch.length > 0 ? 2 : 0)
    const remaining = available - used - labelLen
    if (remaining <= 0) break
    if (chunk.content.length <= remaining) {
      truncatedBatch.push(chunk)
      used += labelLen + chunk.content.length
    } else {
      truncatedBatch.push({ ...chunk, content: chunk.content.slice(0, remaining) })
      break
    }
  }
  const fitted = buildFactExtractionPrompt(filename, truncatedBatch)
  return fitted.length <= maxPromptChars ? fitted : fitted.slice(0, maxPromptChars)
}

function fitReducePromptToBudget(
  title: string,
  template: ReportTemplate,
  facts: Array<{ filename: string; topic: string; statement: string; chunkId: string }>,
  maxPromptChars: number,
  focus?: string | null,
): { prompt: string; truncatedFacts: boolean } {
  const full = buildReduceReportPrompt(title, template, facts, focus)
  if (full.length <= maxPromptChars) return { prompt: full, truncatedFacts: false }

  const kept: typeof facts = []
  const baseOverhead = buildReduceReportPrompt(title, template, [], focus).length
  let used = baseOverhead
  for (const fact of facts) {
    const itemLen = JSON.stringify(fact).length + (kept.length > 0 ? 1 : 0)
    if (used + itemLen > maxPromptChars) break
    kept.push(fact)
    used += itemLen
  }
  const fitted = buildReduceReportPrompt(title, template, kept, focus)
  return {
    prompt: fitted.length <= maxPromptChars ? fitted : fitted.slice(0, maxPromptChars),
    truncatedFacts: kept.length < facts.length,
  }
}

export async function generateReportOutput(
  title: string,
  template: ReportTemplate,
  allocatedDocs: DocumentChunkSet[],
  opts: { llm?: LlmProvider; focus?: string | null; maxBatchChars?: number; maxTotalPromptChars?: number } = {},
): Promise<RawReportOutput> {
  const llm = opts.llm ?? getLlmProvider()
  const maxBatchChars = opts.maxBatchChars ?? MAX_REPORT_BATCH_CHARS
  const maxTotalPromptChars = opts.maxTotalPromptChars ?? MAX_TOTAL_REPORT_CHARS
  const totalChars = allocatedDocs.reduce(
    (sum, d) => sum + d.chunks.reduce((s, c) => s + c.content.length, 0),
    0,
  )

  if (totalChars <= maxBatchChars) {
    const directPrompt = buildDirectReportPrompt(title, template, allocatedDocs, opts.focus)
    // Enforce the strict budget on the FINAL prompt (including instructions,
    // filenames, chunk labels, and all framing overhead).
    if (directPrompt.length <= maxTotalPromptChars) {
      const raw = await llm.generate(directPrompt, { maxTokens: 2048 })
      return parseReportJson(raw)
    }
  }

  // Sequential bounded map-reduce to keep memory and API usage predictable.
  const facts: Array<{ filename: string; topic: string; statement: string; chunkId: string }> = []
  const mapBatchSize = Math.max(1, Math.min(maxBatchChars, Math.floor(maxTotalPromptChars * 0.75)))
  for (const doc of allocatedDocs) {
    const batches = groupChunksIntoBatches(doc.chunks, mapBatchSize)
    for (const batch of batches) {
      const mapPrompt = fitFactPromptToBudget(doc.filename, batch, maxTotalPromptChars)
      const raw = await llm.generate(mapPrompt, { maxTokens: 1024 })
      const parsed = BatchFactsSchema.parse(JSON.parse(stripJsonFences(raw)))
      for (const f of parsed.facts) {
        facts.push({ filename: doc.filename, ...f })
      }
    }
  }

  const { prompt: reducedPrompt, truncatedFacts } = fitReducePromptToBudget(
    title,
    template,
    facts,
    maxTotalPromptChars,
    opts.focus,
  )
  const reducedRaw = await llm.generate(reducedPrompt, { maxTokens: 2048 })
  const output = parseReportJson(reducedRaw)
  if (truncatedFacts) {
    output.limitations = [
      ...output.limitations,
      'Some extracted facts were omitted to keep the synthesis prompt within the 120,000-character limit.',
    ]
  }
  return output
}

export type GroundedReportResult = {
  executiveSummary: string
  keyFindings: Array<{ finding: string; detail: string; citations: SourceRef[] }>
  observations: Array<{ observation: string; detail: string; citations: SourceRef[] }>
  sections: Array<{ heading: string; content: string; citations: SourceRef[] }>
  sources: SourceRef[]
  limitations: string[]
}

/**
 * Hydrates every citation strictly from verified DB chunk & document records.
 * Findings and observations with 0 verified citations are omitted and moved
 * to `limitations` rather than rendered as unsupported claims.
 */
export function groundReportOutput(
  raw: RawReportOutput,
  verifiedChunksById: Map<string, ReportChunkRecord>,
  filenamesByDocId: Map<string, string>,
  extraLimitations: string[] = [],
): GroundedReportResult {
  const limitations = [...extraLimitations, ...raw.limitations]
  const sourcesByChunkId = new Map<string, SourceRef>()

  const resolveCitations = (chunkIds: string[]): SourceRef[] => {
    const seen = new Set<string>()
    const resolved: SourceRef[] = []
    for (const id of chunkIds) {
      if (seen.has(id)) continue
      const chunk = verifiedChunksById.get(id)
      if (!chunk) continue
      const docId = String(chunk.documentId)
      const filename = filenamesByDocId.get(docId)
      if (!filename) continue
      seen.add(id)
      const ref: SourceRef = {
        documentId: docId,
        filename,
        chunkId: String(chunk._id),
        snippet: formatSnippet(chunk.content),
        pageNumber: chunk.pageNumber ?? null,
        pageEnd: chunk.pageEnd ?? null,
        position: chunk.position ?? null,
      }
      resolved.push(ref)
      if (!sourcesByChunkId.has(ref.chunkId)) sourcesByChunkId.set(ref.chunkId, ref)
    }
    return resolved
  }

  const keyFindings: GroundedReportResult['keyFindings'] = []
  for (const item of raw.keyFindings) {
    const citations = resolveCitations(item.chunkIds)
    if (citations.length === 0) {
      limitations.push(`Unverified finding omitted (no valid citation): "${item.finding}".`)
      continue
    }
    keyFindings.push({ finding: item.finding, detail: item.detail, citations })
  }

  const observations: GroundedReportResult['observations'] = []
  for (const item of raw.observations) {
    const citations = resolveCitations(item.chunkIds)
    if (citations.length === 0) {
      limitations.push(`Unverified observation omitted (no valid citation): "${item.observation}".`)
      continue
    }
    observations.push({ observation: item.observation, detail: item.detail, citations })
  }

  const sections = raw.sections.map((section) => ({
    heading: section.heading,
    content: section.content,
    citations: resolveCitations(section.chunkIds),
  }))

  return {
    executiveSummary: raw.executiveSummary,
    keyFindings,
    observations,
    sections,
    sources: Array.from(sourcesByChunkId.values()),
    limitations: Array.from(new Set(limitations)),
  }
}

async function fetchVerifiedReportChunks(
  allowedDocIds: string[],
  scopeKeys: string[],
  raw: RawReportOutput,
): Promise<Map<string, ReportChunkRecord>> {
  const ids = new Set<string>()
  for (const f of raw.keyFindings) f.chunkIds.forEach((id) => ids.add(id))
  for (const o of raw.observations) o.chunkIds.forEach((id) => ids.add(id))
  for (const s of raw.sections) s.chunkIds.forEach((id) => ids.add(id))

  const validIds = Array.from(ids).filter((id) => Types.ObjectId.isValid(id))
  if (validIds.length === 0) return new Map()

  let dbChunks: ReportChunkRecord[]
  try {
    dbChunks = await ChunkModel.find({
      _id: { $in: validIds },
      documentId: { $in: allowedDocIds },
      scopeKey: { $in: scopeKeys },
    } as any)
      .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
      .lean()
  } catch (err) {
    throw new CitationVerificationError('Failed to verify report citations against the database.', err)
  }

  return new Map(dbChunks.map((c) => [String(c._id), c]))
}

export async function generateReport(
  reportId: string,
  generationId: string,
  scopeKeys: string[],
  deps: { llm?: LlmProvider; maxBatchChars?: number; maxTotalChars?: number } = {},
): Promise<void> {
  // Defense-in-depth: every write requires BOTH generationId and status='processing'.
  const activeFilter = { _id: reportId, generationId, status: 'processing' as const }

  try {
    const report = await ReportModel.findOne(activeFilter).lean()
    if (!report) return

    const docIds = report.documentIds.map((id) => String(id))
    const docs = await DocumentModel.find({
      _id: { $in: docIds },
      scopeKey: { $in: scopeKeys },
    } as any)
      .select({ _id: 1, filename: 1, status: 1, scopeKey: 1 })
      .lean()

    if (docs.length !== docIds.length || docs.some((d) => d.status !== 'ready')) {
      await ReportModel.findOneAndUpdate(activeFilter, {
        status: 'error',
        generationId: null,
        error: 'One or more source documents are no longer available for report generation.',
      })
      return
    }

    const docSets: DocumentChunkSet[] = []
    const fingerprintsBefore = new Map<string, string>()
    const filenamesByDocId = new Map<string, string>()

    for (const doc of docs) {
      const id = String(doc._id)
      const chunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
        .sort({ position: 1 })
        .select({ _id: 1, documentId: 1, content: 1, position: 1, pageNumber: 1, pageEnd: 1 })
        .lean()
      fingerprintsBefore.set(id, computeChunksFingerprint(chunks))
      filenamesByDocId.set(id, doc.filename)
      docSets.push({ id, filename: doc.filename, chunks })
    }

    if (docSets.some((ds) => ds.chunks.length === 0)) {
      await ReportModel.findOneAndUpdate(activeFilter, {
        status: 'error',
        generationId: null,
        error: 'All selected documents must contain readable text chunks.',
      })
      return
    }

    const allocated = allocateDocumentBudgets(docSets, deps.maxTotalChars ?? MAX_TOTAL_REPORT_CHARS)
    const rawOutput = await generateReportOutput(
      report.title,
      report.template as ReportTemplate,
      allocated.allocatedDocs,
      { llm: deps.llm, focus: report.focus, maxBatchChars: deps.maxBatchChars },
    )

    const verifiedMap = await fetchVerifiedReportChunks(docIds, scopeKeys, rawOutput)
    const grounded = groundReportOutput(rawOutput, verifiedMap, filenamesByDocId, allocated.limitations)

    // Recheck all source document fingerprints before persisting as ready.
    const snapshots = []
    for (const doc of docs) {
      const id = String(doc._id)
      const currentChunks = await ChunkModel.find({ documentId: doc._id, scopeKey: doc.scopeKey })
        .sort({ position: 1 })
        .select({ position: 1, content: 1, _id: 0 })
        .lean()
      const currentFp = computeChunksFingerprint(currentChunks)
      if (currentChunks.length === 0 || currentFp !== fingerprintsBefore.get(id)) {
        await ReportModel.findOneAndUpdate(activeFilter, {
          status: 'error',
          generationId: null,
          error: 'One or more source documents changed while the report was generating. Please retry.',
        })
        return
      }
      snapshots.push({ documentId: doc._id, filename: doc.filename, fingerprint: currentFp })
    }

    await ReportModel.findOneAndUpdate(activeFilter, {
      status: 'ready',
      generationId: null,
      error: null,
      documentSnapshots: snapshots,
      executiveSummary: grounded.executiveSummary,
      keyFindings: grounded.keyFindings,
      observations: grounded.observations,
      sections: grounded.sections,
      sources: grounded.sources,
      limitations: grounded.limitations,
      generatedAt: new Date(),
    })
  } catch (err) {
    const message = isRateLimitError(err)
      ? 'The assistant is busy right now. Please try again in a moment.'
      : err instanceof CitationVerificationError
        ? 'Could not verify report citations. Please try again.'
        : err instanceof z.ZodError || err instanceof SyntaxError
          ? 'Could not structure the report. Please try again.'
          : 'Report generation failed. Please try again.'

    await ReportModel.findOneAndUpdate(activeFilter, {
      status: 'error',
      generationId: null,
      error: message,
    }).catch(() => {
      // Best effort if report was deleted mid-generation.
    })
  }
}

export async function recoverInterruptedReports(): Promise<number> {
  const result = await ReportModel.updateMany(
    { status: 'processing' },
    {
      $set: {
        status: 'error',
        generationId: null,
        error: 'Report generation was interrupted by a server restart. Please retry.',
      },
    },
  )
  return result.modifiedCount ?? 0
}
