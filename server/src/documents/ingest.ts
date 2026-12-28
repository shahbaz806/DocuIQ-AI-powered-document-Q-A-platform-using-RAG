import { DocumentModel } from '../models/Document.js'
import { ChunkModel } from '../models/Chunk.js'
import { chunkSegments } from '../rag/chunker.js'
import { getEmbeddingProvider } from '../rag/provider.js'
import { extractDocumentPages } from './parse.js'
import { DEMO_SEED_SCOPE_KEY } from './scope.js'

const EMBED_BATCH_SIZE = 50

export async function ingestDocument(
  documentId: string,
  buffer: Buffer,
  mimeType: string,
  scope: { demoSessionId?: string | null; scopeKey: string },
): Promise<void> {
  try {
    const segments = await extractDocumentPages(buffer, mimeType)
    const chunks = await chunkSegments(segments)

    if (chunks.length === 0) {
      await DocumentModel.findByIdAndUpdate(documentId, {
        status: 'error',
        error: 'No readable text was found in this file.',
      })
      return
    }

    const embeddings = getEmbeddingProvider()
    let position = 0

    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE)
      const vectors = await embeddings.embed(batch.map((c) => c.content))
      await ChunkModel.insertMany(
        batch.map((chunk, j) => ({
          documentId,
          content: chunk.content,
          embedding: vectors[j],
          position: position++,
          pageNumber: chunk.pageNumber,
          pageEnd: chunk.pageEnd,
          isSeed: scope.scopeKey === DEMO_SEED_SCOPE_KEY,
          demoSessionId: scope.demoSessionId ?? null,
          scopeKey: scope.scopeKey,
        })),
      )
    }

    await DocumentModel.findByIdAndUpdate(documentId, {
      status: 'ready',
      chunkCount: chunks.length,
    })
  } catch (err) {
    // A batch may have inserted before a later batch failed (for example a
    // rate limit that survived every retry). Remove any chunks already stored
    // for this document so a failed ingest leaves nothing the retriever would
    // still surface, then record the failure on the document.
    //
    // Guard the cleanup so that even if it fails, the document is still marked
    // error. A document stuck in processing makes the admin page poll forever,
    // and an unhandled rejection would escape the fire-and-forget ingest call.
    try {
      await ChunkModel.deleteMany({ documentId })
    } catch {
      // Best effort. Fall through and still record the error below.
    }
    await DocumentModel.findByIdAndUpdate(documentId, {
      status: 'error',
      chunkCount: 0,
      error: err instanceof Error ? err.message : 'Processing failed.',
    })
  }
}
