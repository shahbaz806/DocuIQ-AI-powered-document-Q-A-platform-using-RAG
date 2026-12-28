# DocuIQ — Phased Implementation Roadmap

This roadmap follows Section 8 of `DOCUIQ_MASTER_PRD.md`, evolving the existing DocuIQ codebase incrementally without breaking current auth, upload, ingestion, or chat flows.

## Phase 0: Architecture Audit & Preparation (Current Phase)
- Complete read-only audit of frontend, backend, DB models, RAG pipeline, and security.
- Deliver `docs/ARCHITECTURE.md`, `docs/DATA_FLOW.md`, `docs/TECHNICAL_GAPS.md`, `docs/IMPLEMENTATION_ROADMAP.md`, and `AGENTS.md`.
- **Gate**: User approval of audit and roadmap before any source code edits.

## Phase 1: Smart Citation & Evidence Viewer (F01)
- **Backend**:
  - Update PDF parsing (`server/src/documents/parse.ts`) to extract per-page text when available, preserving page numbers without inventing them for DOCX/TXT or legacy chunks.
  - Extend `ChunkModel` with optional `pageNumber` and `charStart`/`charEnd` metadata; extend `MessageModel.sources` with optional `pageNumber` and `position`.
  - Add chunk-reference validation in `server/src/rag/answer.ts` and `GET /api/documents/:id/chunks` (or enhanced preview endpoint returning chunk boundaries) with `ObjectId` validation and `buildDocumentScope` enforcement.
- **Frontend**:
  - Upgrade `SourceChips.tsx` and `ChatMessage.tsx` to display page numbers when available (and "Page unavailable" when absent).
  - Upgrade `DocumentPreview.tsx` into an interactive Evidence Viewer supporting deep-linking from citation clicks, highlighting the cited chunk passage, and scrolling to its location.
- **Verification**: Unit + integration + auth tests for citation validation and scoping; `npm run build` on client & server.

## Phase 2: Automatic Document Summary (F02)
- **Backend**:
  - Add `DocumentSummaryModel` (`documentId`, `scopeKey`, `uploadedBy`, `status`, `error`, `shortSummary`, `detailedSummary`, `keyPoints`, `importantDates`, `entities`, `terms`, `chunkCount`, timestamps).
  - Implement hierarchical/map-reduce summarization service in `server/src/rag/` using `getLlmProvider()` (supporting configurable `maxTokens` on `LlmProvider`).
  - Add `POST /api/documents/:id/summary`, `GET /api/documents/:id/summary`, and PDF export endpoint (or structured JSON for client PDF export) with ownership checks.
- **Frontend**:
  - Add Summaries view/drawer accessible from `DocumentsPanel` / navigation, displaying generation status, structured sections, regenerate button, and PDF export.
- **Verification**: Tests for long-document chunked summarization, error handling, ownership isolation, and builds.

## Phase 3: Multi-Document Reasoning (F03)
- **Backend**:
  - Update `VECTOR_INDEX_DEFINITION` (`server/src/rag/vectorIndex.ts`) to include `{ type: 'filter', path: 'documentId' }` alongside `scopeKey` (and document `recreate:chunk-index` migration).
  - Extend `POST /api/conversations/chat` to accept optional `documentIds: string[]`, validate ownership of every ID via `buildDocumentScope(req.user)`, and pass filtered retrieval to `retrieve`.
  - Update `buildGroundedPrompt` (`server/src/rag/prompt.ts`) to instruct the LLM to preserve source-specific attribution and highlight conflicting information across documents.
- **Frontend**:
  - Add multi-document selection controls in `ChatPage.tsx` / `DocumentsPanel.tsx` and display active document filter pills in the chat header.
- **Verification**: Tests for cross-document retrieval, conflict surfacing, empty retrieval, and unauthorized `documentIds` rejection.

## Phase 4: Hybrid Search and Reranking (F04)
- **Backend**:
  - Add keyword/lexical retrieval alongside `$vectorSearch` in `server/src/rag/retriever.ts` (Atlas Search `$search` text index or scoped lexical search) respecting `scopeKey` and `documentId` filters.
  - Implement Reciprocal Rank Fusion (RRF) + chunk deduplication + configurable reranking and `topK`.
  - Expose configurable retrieval settings (e.g., `mode`, `topK`, `rerank`) while keeping `EMBEDDING_DIMENSIONS = 768` unchanged.
- **Frontend**:
  - Add retrieval configuration controls in Chat / Settings (hybrid vs. vector vs. keyword, top-K).
- **Verification**: Unit tests for vector-only, keyword-only, hybrid fusion, deduplication, and tenant isolation.

## Phase 5: AI Document Comparison (F05)
- **Backend**:
  - Add `DocumentComparisonModel` storing `leftDocumentId`, `rightDocumentId`, `scopeKey`, `userId`, `status`, `error`, and the 7 required output sections (overview, important changes, added, removed, modified, supporting evidence, limitations).
  - Implement section-by-section comparison pipeline in `server/src/rag/` citing both documents.
  - Add `/api/comparisons` routes with dual-document ownership validation.
- **Frontend**:
  - Add Document Comparison page with two-document selector, side-by-side comparison view, and clickable citations.
- **Verification**: Tests for comparison grounding, large-document chunking, and ownership checks.

## Phase 6: Document Intelligence Dashboard (F06)
- **Backend**:
  - Add query telemetry persistence (`QueryLogModel` recording `userId`, `scopeKey`, `latencyMs`, `grounded`, `success`, `topics`, `createdAt`).
  - Add `GET /api/dashboard` aggregating real counts from `DocumentModel`, `MessageModel`, and `QueryLogModel` scoped to the authenticated user, plus document search/filter query params.
- **Frontend**:
  - Add Dashboard page as workspace overview with real metrics, recent activity, latency/success stats, document search/filters, and empty/loading/error states.
  - Add Settings page for workspace/retrieval preferences.
- **Verification**: Tests verifying 100% real DB-backed metrics and strict user isolation.

## Phase 7: AI Report Generator (F07)
- **Backend**:
  - Add `ReportModel` (`userId`, `scopeKey`, `title`, `documentIds`, `status`, `error`, `executiveSummary`, `keyFindings`, `observations`, `sections`, `sources`, timestamps).
  - Implement grounded multi-document report generator with retry support and PDF export.
  - Add `/api/reports` CRUD + generate + retry + export endpoints.
- **Frontend**:
  - Add Reports page with report builder, report viewer with traceable citations, retry action, PDF export, and report history.
- **Verification**: Tests for report generation, citation traceability, retry flow, and ownership isolation.

## Phase 8: RAG Evaluation Dashboard (F08)
- **Backend**:
  - Add `EvalDatasetModel` and `EvalRunModel`.
  - Implement evaluation runner executing datasets against `retrieve` and `answerQuestion`, computing real `Recall@K`, groundedness score, average latency, and failure count, and storing config snapshots.
  - Add `/api/evaluations` routes for datasets, runs, and historical comparison.
- **Frontend**:
  - Add RAG Evaluation page with dataset management, run launcher, charts/tables comparing historical runs, and empty/error states.
- **Verification**: Tests for Recall@K math, groundedness evaluation, empty dataset handling, and full regression suite + `npm run build` on client and server.
