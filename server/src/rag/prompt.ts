import type { RetrievedChunk } from './types.js'

export const NO_CONTEXT_RESPONSE =
  'I do not know. I could not find anything in the uploaded documents that answers that question.'

export function isNoContextResponse(answer: string): boolean {
  return answer.trim() === NO_CONTEXT_RESPONSE
}

export function buildGroundedPrompt(
  question: string,
  chunks: RetrievedChunk[],
  opts: { multiDoc?: boolean } = {},
): string {
  const context = chunks
    .map((c, i) => {
      const pageLabel =
        typeof c.pageNumber === 'number'
          ? c.pageEnd && c.pageEnd !== c.pageNumber
            ? `, p. ${c.pageNumber}-${c.pageEnd}`
            : `, p. ${c.pageNumber}`
          : ''
      return `[Source ${i + 1}: ${c.filename}${pageLabel}]\n${c.content}`
    })
    .join('\n\n')

  const isMultiDoc = opts.multiDoc || new Set(chunks.map((c) => c.documentId)).size > 1
  const rules = [
    '1. Answer using only the context below. Do not use outside knowledge.',
    '2. If the context does not contain the answer, reply exactly: "I do not know. I could not find anything in the uploaded documents that answers that question."',
    '3. Do not guess, infer beyond the context, or fill gaps with general knowledge.',
    '4. Cite the source name when you state a fact.',
  ]

  if (isMultiDoc) {
    rules.push(
      '5. When evidence comes from multiple documents, attribute each claim to its specific source document.',
      '6. If different documents contain conflicting information (such as different numbers, dates, policies, or conditions), explicitly report the conflict and cite each source rather than silently merging or choosing one.',
    )
  }

  return [
    'You are a knowledge assistant answering questions about a specific set of documents.',
    '',
    'Rules you must follow:',
    ...rules,
    '',
    'Context:',
    context,
    '',
    `Question: ${question}`,
    '',
    'Answer:',
  ].join('\n')
}
