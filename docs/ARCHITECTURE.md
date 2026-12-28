# DocuIQ — Existing System Architecture

This document captures the current, verified architecture of the DocuIQ codebase prior to implementing the features in `DOCUIQ_MASTER_PRD.md`.

## 1. High-Level Overview

DocuIQ is a full-stack TypeScript monorepo split into two independent packages:
- **`client/`**: React 19 + Vite 8 + React Router v7 single-page application.
- **`server/`**: Node.js (ESM) + Express 5 + Mongoose 9 + LangChain.js REST API backed by MongoDB Atlas (storage + Atlas Vector Search) and configurable AI providers (`gemini` or `workers-ai`).

## 2. Frontend Architecture (`client/`)

### Entry & Routing
- `client/src/main.tsx`: Mounts `<App />` in `StrictMode`.
- `client/src/App.tsx`: Wraps the app in `BrowserRouter`, `ToastProvider`, and `AuthProvider`. `Shell` gates access on `token` (rendering `LoginPage` when unauthenticated) and defines two routes:
  - `/` → `ChatPage`
  - `/admin` → `AdminPage` (guarded by `user?.role === 'admin'`, otherwise `<Navigate to="/" />`)

### State, Auth & API Layer
- `client/src/auth/AuthContext.tsx`: Manages `token`, `user` (`{ email, role }`), and `isDemo` in React state and `localStorage` (`token`, `user`, `isDemo`). Exposes `login`, `register`, `loginDemo`, and `logout`.
- `client/src/api/client.ts`: Thin `fetch` wrapper (`api.get`, `api.post`, `api.postForm`, `api.del`) targeting `import.meta.env.VITE_API_URL ?? 'http://localhost:4000'`. Throws `ApiError(message, status, code)` and invokes a module-level `rateLimitHandler` on HTTP `429`.

### Pages & Components
- `client/src/pages/LoginPage.tsx`: Marketing/landing page with live-demo button (`loginDemo`), email/password login/register form, and static sample conversation.
- `client/src/pages/ChatPage.tsx`: Main workspace with mobile drawer (`mobileNavOpen`), sidebar tabs (`Chats` / `Documents` for `user` and `demo` roles), `ConversationSidebar`, `DocumentsPanel`, message list (`ChatMessage`), and question composer.
- `client/src/pages/AdminPage.tsx`: Admin-only view for managing the shared demo seed corpus (`DocumentUploader` + `DocumentList` with 2-second polling while any document has `status === 'processing'`).
- `client/src/components/ChatMessage.tsx`: Renders assistant answers with custom inline markup (`[Source N: filename]`, `` `code` ``, `**bold**`, `*italic*`) and ordered/unordered lists. Derives `ungrounded` from `message.role === 'assistant' && message.sources.length === 0`.
- `client/src/components/SourceChips.tsx`: Expandable citation chips displaying `filename` and a `200`-character `snippet`.
- `client/src/components/DocumentPreview.tsx`: Modal dialog fetching `GET /api/documents/:id/preview` and rendering extracted chunk text (capped at `300,000` characters).
- `client/src/components/DocumentsPanel.tsx`, `DocumentList.tsx`, `DocumentRow.tsx`, `DocumentUploader.tsx`: Workspace document upload, status badges (`processing`, `ready`, `error`), demo slot/size caps, expiry countdown, and deletion.
- `client/src/components/ConversationSidebar.tsx`: Lists conversations, supports new chat and deletion.
- `client/src/components/Toast.tsx`: Global notification stack wired to `setRateLimitHandler`.

## 3. Backend Architecture (`server/`)

### Server Lifecycle & Express App
- `server/src/index.ts`: Connects to MongoDB (`connectDb`), runs `cleanupExpiredDemoUploads()`, triggers non-blocking `ensureVectorIndex(ChunkModel.collection)`, schedules demo cleanup every 15 minutes, and starts Express on `env.PORT`.
- `server/src/app.ts` (`createApp`): Configures `trust proxy = 1`, `cors()`, `express.json()`, `/api/health`, `/api/auth`, `/api/documents`, `/api/conversations`, and global error handling (including `LIMIT_FILE_SIZE` → `413`).

### Configuration & Rate Limiting
- `server/src/config/env.ts`: Validates `MONGODB_URI`, `AI_PROVIDER` (`'gemini' | 'workers-ai'`, default `'gemini'`), `GEMINI_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `JWT_SECRET`, and `PORT` via Zod.
- `server/src/config/rateLimit.ts`: `express-rate-limit` limiters (`chat`: 15/10m, `uploads`: 5/1h, `demoLogin`: 10/10m, `auth`: 10/10m), returning `429` with `code: 'RATE_LIMITED'`.

### Authentication & Authorization
- `server/src/auth/jwt.ts`: `signToken` / `verifyToken` using `JWT_SECRET` (7-day expiry). `TokenPayload` contains `{ userId, role: 'admin' | 'user', demoSessionId? }`.
- `server/src/auth/middleware.ts`: `requireAuth` (Bearer JWT verification) and `requireAdmin` (`req.user?.role === 'admin'`).
- `server/src/auth/routes.ts`:
  - `POST /api/auth/register`: Atomically claims first-admin via `BootstrapModel` (`ADMIN_CLAIM_ID = 'admin-claimed'`), hashes password with `bcryptjs` (cost 10), returns JWT.
  - `POST /api/auth/login`: Verifies email + `bcrypt.compare`, returns JWT.
  - `POST /api/auth/demo`: Finds `demo@docuchat.app` (`isDemo: true`), generates `demoSessionId = randomUUID()`, provisions fixture conversations via `copyDemoConversationFixtures`, returns demo JWT.

### Scope & Multi-Tenant Isolation
- `server/src/documents/scope.ts`:
  - `buildRetrievalScope(user)`: Returns `[DEMO_SEED_SCOPE_KEY, user.demoSessionId]` for demo sessions, `[DEMO_SEED_SCOPE_KEY]` for admins, and `[user.userId]` for regular users.
  - `buildDocumentScope(user)`: Enforces MongoDB query filters for document listing, preview, status, and deletion.
  - Demo caps: `DEMO_MAX_DOCUMENTS = 3`, `DEMO_MAX_FILE_BYTES = 2 * 1024 * 1024`, TTL `DEMO_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000` (`server/src/documents/cleanup.ts`).
- `server/src/conversations/scope.ts`: `buildConversationScope(user)` scopes conversations by `userId` (and `demoSessionId` for demo sessions).

### Document Ingestion & Parsing
- `server/src/documents/routes.ts`:
  - `GET /api/documents`: Lists scoped documents with `owned` flag.
  - `GET /api/documents/:id/preview`: Joins ordered `ChunkModel` contents (max `300,000` chars).
  - `GET /api/documents/:id/status`: Polling endpoint for ingestion status.
  - `POST /api/documents`: `multer.memoryStorage()` (10 MB max), validates MIME type, enforces demo caps, creates `DocumentModel` (`status: 'processing'`), fires async `ingestDocument(...)`, returns `202`.
  - `DELETE /api/documents/:id`: Ownership-checked deletion of document and its chunks.
- `server/src/documents/parse.ts`: `extractText` handles `text/plain`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document` (`mammoth`), and `application/pdf` (`pdf-parse`).
- `server/src/documents/ingest.ts`: `extractText` → `chunkText` → batched `embeddings.embed` (batch size `50`) → `ChunkModel.insertMany` → `DocumentModel` `status: 'ready'`. On failure, cleans up partial chunks and marks `status: 'error'`.

### RAG Pipeline & Providers
- `server/src/rag/chunker.ts`: `RecursiveCharacterTextSplitter` (`chunkSize: 1000`, `chunkOverlap: 200`).
- `server/src/rag/provider.ts`:
  - `GeminiEmbeddings`: `gemini-embedding-001` with `outputDimensionality: 768`.
  - `GeminiLlm`: `gemini-3.6-flash` with `temperature: 0`.
  - `WorkersAiEmbeddings`: `@cf/baai/bge-base-en-v1.5` (768-dim, batch 100).
  - `WorkersAiLlm`: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (`temperature: 0`, `max_tokens: 1024`).
  - Shared `withRetry` (4 attempts, exponential backoff) and `assertCompleteEmbeddings` (`EMBEDDING_DIMENSIONS = 768`).
- `server/src/rag/vectorIndex.ts`: Defines `VECTOR_INDEX_NAME = 'chunk_vector_index'` (768-dim cosine vector on `embedding`, filter on `scopeKey`) and `ensureVectorIndex`.
- `server/src/rag/retriever.ts`: `retrieve` embeds query and runs `ChunkModel.aggregate` with `$vectorSearch` (`DEFAULT_K = 5`, `numCandidates = Math.max(k * 20, 50)`, `filter: scopeFilter`) + `$lookup` on `documents`.
- `server/src/rag/prompt.ts` & `server/src/rag/answer.ts`: `answerQuestion` retrieves chunks, returns `NO_CONTEXT_RESPONSE` (`grounded: false`) if 0 chunks or if the LLM refuses, otherwise returns `{ answer, sources, grounded: true }` with deduplicated `200`-char snippets.

## 4. MongoDB Models (`server/src/models/`)

| Model | Collection | Key Fields | Indexes |
| --- | --- | --- | --- |
| `UserModel` | `users` | `email`, `passwordHash`, `role`, `isDemo`, timestamps | `email` (unique) |
| `BootstrapModel` | `bootstraps` | `_id` (`'admin-claimed'`), timestamps | `_id` |
| `DocumentModel` | `documents` | `filename`, `mimeType`, `size`, `status`, `error`, `chunkCount`, `uploadedBy`, `isSeed`, `demoSessionId`, `scopeKey`, timestamps | `isSeed`, `demoSessionId`, `scopeKey` |
| `ChunkModel` | `chunks` | `documentId`, `content`, `embedding` (`[Number]`, 768-dim), `position`, `isSeed`, `demoSessionId`, `scopeKey` | `documentId`, `isSeed`, `demoSessionId`, `scopeKey`, Atlas `chunk_vector_index` |
| `ConversationModel` | `conversations` | `userId`, `demoSessionId`, `isDemoExample`, `title`, timestamps | `userId`, `demoSessionId` |
| `MessageModel` | `messages` | `conversationId`, `role`, `content`, `sources` (`[{ documentId, filename, chunkId, snippet }]`), timestamps | `conversationId` |
