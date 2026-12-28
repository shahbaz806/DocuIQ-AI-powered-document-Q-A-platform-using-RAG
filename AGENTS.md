# DocuIQ — Project Engineering Rules (`AGENTS.md`)

These rules apply to all AI coding agents and contributors working in `d:\docuchat-main`.

## 1. Core Principles
- **Enhance, Never Rewrite**: This is a working production-structured codebase. Preserve existing authentication, document upload/ingestion, demo sandbox isolation, and RAG chat flows.
- **No Docker**: Do not introduce Dockerfiles or container orchestration.
- **Preserve Tech Stack**: Keep React + Vite + TypeScript (`client/`), Node.js + Express + TypeScript + Mongoose + LangChain.js (`server/`), MongoDB Atlas + Atlas Vector Search, and the dual `gemini` / `workers-ai` provider abstraction.
- **Reuse Providers & Dimensions**: Always use `getLlmProvider()` and `getEmbeddingProvider()` from `server/src/rag/provider.ts`. Never change `EMBEDDING_DIMENSIONS` (`768`) without an explicit migration plan.

## 2. Security & Multi-Tenant Isolation
- **Strict Scoping**: Every document, chunk, conversation, message, summary, comparison, report, and evaluation query MUST enforce user/session ownership via `buildDocumentScope`, `buildRetrievalScope`, or `buildConversationScope` (`server/src/documents/scope.ts`, `server/src/conversations/scope.ts`).
- **Validate Inputs**: Validate all `req.params.id` values as valid MongoDB `ObjectId`s (return `400` on invalid IDs) and validate request bodies with `zod`.
- **Never Trust Client IDs**: Always verify ownership of client-supplied `documentIds` or `conversationId` on the server before querying or passing them to the RAG pipeline.
- **No Secret Exposure**: Never log or return `GEMINI_API_KEY`, `CLOUDFLARE_API_TOKEN`, `JWT_SECRET`, `MONGODB_URI`, or raw document contents in error logs.
- **Preserve Rate Limiting**: Keep `express-rate-limit` protections (`server/src/config/rateLimit.ts`) on auth, upload, and chat endpoints, and apply appropriate limiters to new AI-heavy endpoints.

## 3. AI Grounding & Data Integrity
- **No Fabricated Citations or Metrics**: Never invent page numbers, chunk references, or evaluation/dashboard statistics. If page metadata is unavailable, represent it as `null`/unavailable.
- **Validate Citations**: Every returned citation must correspond to an actual retrieved `ChunkModel` record belonging to the caller's scope.
- **Honest Refusals**: Preserve `NO_CONTEXT_RESPONSE` behavior when retrieval returns no relevant chunks or the model lacks evidence.

## 4. Code Organization & Verification
- **Separation of Concerns**: Keep RAG logic in `server/src/rag/`, document parsing/ingestion in `server/src/documents/`, route handlers thin, and React API calls in `client/src/api/client.ts`.
- **Phased Execution**: Implement one phase at a time per `docs/IMPLEMENTATION_ROADMAP.md`. Do not advance phases until acceptance criteria and tests pass.
- **Required Checks After Every Phase**:
  - Server tests: `cd server && npm test`
  - Server build: `cd server && npm run build`
  - Client lint & build: `cd client && npm run lint && npm run build`
