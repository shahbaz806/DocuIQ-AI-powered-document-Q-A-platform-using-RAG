# DocuIQ — Technical Gaps & Risk Assessment

This document maps the existing codebase against the requirements in `DOCUIQ_MASTER_PRD.md` and identifies technical gaps, security considerations, performance risks, and compatibility constraints.

## 1. Feature-by-Feature Gap Analysis

### F01 — Smart Citation & Evidence Viewer
- **Existing**: `MessageModel.sources` stores `{ documentId, filename, chunkId, snippet }` (`200`-char slice). `SourceChips.tsx` expands inline to show `snippet`; `DocumentPreview.tsx` renders concatenated chunks (`GET /api/documents/:id/preview`).
- **Missing**:
  - Page number extraction during PDF parsing (`pdf-parse` in `server/src/documents/parse.ts` currently returns flat `text` with no per-page boundaries) and `pageNumber` / `chunkPosition` fields on `ChunkModel` and `MessageModel.sources`.
  - Citation reference validation against stored/retrieved chunks before persisting or returning answers.
  - Deep-linking from a clicked citation chip in `ChatMessage.tsx` / `SourceChips.tsx` to `DocumentPreview` (or a dedicated Document Viewer) with passage highlighting and scroll-to-chunk.
  - Explicit insufficient-evidence UI/metadata beyond exact string matching `NO_CONTEXT_RESPONSE`.

### F02 — Automatic Document Summary
- **Existing**: None. `DocumentModel` has no summary fields, and there is no summarization endpoint or UI.
- **Missing**:
  - Data model (`DocumentSummaryModel` or embedded/referenced schema) storing `shortSummary`, `detailedSummary`, `keyPoints`, `importantDates`, `entities`, `terms`, `status`, `error`, `sourceChunkCount`, and ownership (`scopeKey` / `userId`).
  - Hierarchical / map-reduce chunk summarization pipeline (`server/src/rag/`) that respects LLM token limits (note: `WorkersAiLlm` currently caps `max_tokens: 1024` in `server/src/rag/provider.ts`).
  - API endpoints to trigger, fetch, and regenerate summaries, plus PDF export.
  - Frontend Summaries page/drawer and PDF export trigger.

### F03 — Multi-Document Reasoning
- **Existing**: `buildRetrievalScope(req.user)` searches all documents in the user's `scopeKey`. `ConversationModel` does not store selected `documentIds`.
- **Missing**:
  - Optional `documentIds?: string[]` parameter on `POST /api/conversations/chat` (and persisted on `ConversationModel` / `MessageModel` if needed) with server-side ownership validation against `buildDocumentScope(req.user)`.
  - Atlas Vector Search filter support for `documentId` (`$in` filter on `chunk_vector_index` — currently `VECTOR_INDEX_DEFINITION` in `server/src/rag/vectorIndex.ts` only indexes `scopeKey` as a filter field).
  - Prompting and synthesis logic in `server/src/rag/prompt.ts` to attribute facts per source and explicitly surface conflicting information rather than merging it.
  - Frontend multi-document selector in `ChatPage.tsx` / `DocumentsPanel.tsx`.

### F04 — Hybrid Search and Reranking
- **Existing**: Pure vector search in `server/src/rag/retriever.ts` (`$vectorSearch` on `chunk_vector_index`, `DEFAULT_K = 5`).
- **Missing**:
  - Keyword/lexical retrieval path (Atlas Search `$search` text index on `chunks.content` + `scopeKey` / `documentId`, or a scoped MongoDB text/BM25 fallback for environments without an Atlas Search index).
  - Score fusion / ranking strategy (e.g., Reciprocal Rank Fusion) combining vector and keyword results.
  - Chunk deduplication and reranking stage.
  - Configurable retrieval options (`topK`, `mode`: `'vector' | 'keyword' | 'hybrid'`, `rerank`).

### F05 — AI Document Comparison
- **Existing**: None.
- **Missing**:
  - Comparison model (`DocumentComparisonModel`) with ownership/scope, `leftDocumentId`, `rightDocumentId`, status, and structured diff output (overview, important changes, added, removed, modified, supporting evidence with citations to both docs, limitations).
  - Section/chunk alignment and map-reduce comparison pipeline for large documents.
  - API routes (`POST /api/comparisons`, `GET /api/comparisons`, `GET /api/comparisons/:id`) with strict ownership checks on both documents.
  - Frontend Document Comparison page with dual document selector and side-by-side / structured diff viewer.

### F06 — Document Intelligence Dashboard
- **Existing**: No analytics or telemetry persistence. `ChatPage` does not record query latency or topic metadata.
- **Missing**:
  - Query telemetry logging (e.g., `QueryLogModel` or fields on `MessageModel`: `latencyMs`, `grounded`, `status`, `topics`, `scopeKey`, `userId`, `createdAt`).
  - Aggregation endpoint (`GET /api/dashboard`) computing real counts from `DocumentModel`, `ConversationModel`, `MessageModel`, and query logs scoped to `req.user`.
  - Document search and status/type filters.
  - Frontend Dashboard page with real-data cards, recent activity, latency/success stats, and empty/loading/error states.

### F07 — AI Report Generator
- **Existing**: None.
- **Missing**:
  - Report model (`ReportModel`) storing custom title, selected `documentIds`, executive summary, key findings, observations, structured sections, source references, `status`, `error`, ownership (`userId`, `scopeKey`).
  - Multi-document report generation pipeline with grounded citations and retry support for failed runs.
  - PDF export endpoint or client-side formatted PDF generation.
  - Frontend Reports page (generator form, report viewer, report history, retry & PDF export).

### F08 — RAG Evaluation Dashboard
- **Existing**: Offline Vitest unit/integration tests (`server/tests/`), no runtime evaluation datasets or run tracking.
- **Missing**:
  - Models for `EvalDatasetModel` (questions + expected `chunkIds` / `documentIds`) and `EvalRunModel` (dataset ref, retrieval/LLM config snapshot, per-question results, Recall@K, groundedness score, latency, failure count).
  - Evaluation runner executing against the real `retrieve` / `answerQuestion` pipeline, computing Recall@K and LLM-or-heuristic groundedness without fabricated metrics.
  - API endpoints for dataset CRUD, running evaluations, and comparing historical runs.
  - Frontend RAG Evaluation page with dataset manager, run trigger, historical comparison tables/charts.

### UX & Navigation Gaps (`DOCUIQ_MASTER_PRD.md` Section 5)
- Current `App.tsx` only has `/` (`ChatPage`) and `/admin` (`AdminPage`), with no Settings, Dashboard, Document Viewer, Comparison, Summaries, Reports, or RAG Evaluation views.

## 2. Security, Performance, and Compatibility Risks

### Security Risks
1. **Unvalidated `req.params.id` ObjectId format**: Routes like `GET /api/documents/:id/preview`, `DELETE /api/documents/:id`, and `GET /api/conversations/:id` pass `req.params.id` directly to Mongoose `findOne`. A malformed ID throws a Mongoose `CastError` that falls through to the global `500` handler instead of returning `400`.
2. **No explicit request-body validation middleware**: `auth/routes.ts` and `conversations/routes.ts` do manual `req.body ?? {}` checks rather than Zod schemas (even though `zod` is already installed).
3. **CORS configuration**: `app.use(cors())` in `server/src/app.ts` allows all origins by default.
4. **Vector index filter field limitation**: `VECTOR_INDEX_DEFINITION` only includes `scopeKey` as a filter field. Filtering by `documentId` in F03/F04 requires updating the Atlas vector index definition (or post-filtering, which risks under-fetching and must still enforce `scopeKey`).
5. **Cross-workspace leakage risk**: New collections (summaries, comparisons, reports, eval datasets, query logs) must consistently enforce `buildDocumentScope` / `buildConversationScope` patterns so regular users, demo sessions, and admins never see each other's data.

### Performance Risks
1. **Synchronous/in-process async ingestion**: `ingestDocument` runs in the Express Node process via fire-and-forget `void ingestDocument(...)`. Long summarizations, comparisons, and report generations can hit memory/CPU limits or be lost on process restart if not tracked with status + error recovery.
2. **Gemini / Workers AI rate limits**: `rateLimit.ts` limits chat to `15/10m` and uploads to `5/1h`. Multi-step map-reduce pipelines (F02, F05, F07, F08) make multiple LLM calls per user action and will need careful batching, `withRetry`, and concurrency control.
3. **Workers AI `max_tokens: 1024`**: `WorkersAiLlm` in `server/src/rag/provider.ts` hardcodes `max_tokens: 1024`, which may truncate long summaries, comparisons, or reports unless made configurable per call.
4. **Large document preview**: `GET /api/documents/:id/preview` loads all chunks into memory and joins them up to `300,000` chars.

### Compatibility Risks
1. **Atlas Vector Index schema changes**: Adding `documentId` to `VECTOR_INDEX_DEFINITION.fields` requires running `npm run recreate:chunk-index` on Atlas, which temporarily rebuilds the index.
2. **Existing `ChunkModel` records**: Existing chunks lack `pageNumber` and `sectionTitle`. All new features (especially F01) must gracefully treat missing page metadata as unavailable (`null`/`undefined`), never inventing page numbers.
3. **Existing `MessageModel` records**: Existing messages lack `latencyMs` or `grounded` persisted in MongoDB; `ChatMessage.tsx` and the F06 Dashboard must handle legacy messages without those fields.
4. **Dual AI provider support**: `env.ts` and `provider.ts` support both `gemini` and `workers-ai` (with `render.yaml` defaulting to `workers-ai`). New LLM features must go through `LlmProvider` / `getLlmProvider()` rather than hardcoding Gemini-only SDK calls.
