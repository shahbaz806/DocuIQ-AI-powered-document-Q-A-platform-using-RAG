# DocuIQ — Data Flow

This document traces the end-to-end data flows in the existing DocuIQ application.

## 1. Authentication & Session Flow

```
Client (LoginPage / AuthContext)
  ├─ POST /api/auth/register { email, password }
  │    └─ authRouter -> BootstrapModel (atomic admin claim) -> bcrypt.hash -> UserModel.create -> signToken(userId, role)
  ├─ POST /api/auth/login { email, password }
  │    └─ authRouter -> UserModel.findOne -> bcrypt.compare -> signToken(userId, role)
  └─ POST /api/auth/demo {}
       └─ authRouter -> cleanupExpiredDemoUploads() -> UserModel.findOne(isDemo) -> randomUUID() -> copyDemoConversationFixtures() -> signToken(userId, 'user', demoSessionId)
```

- Client stores `{ token, user, isDemo }` in `localStorage` and attaches `Authorization: Bearer <token>` on all subsequent `api.*` requests (`client/src/api/client.ts`).
- Backend `requireAuth` (`server/src/auth/middleware.ts`) verifies the JWT and attaches `req.user = { userId, role, demoSessionId? }`.

## 2. Document Upload & Ingestion Flow

```
Client (DocumentUploader)
  └─ POST /api/documents (multipart/form-data, field: file)
       └─ requireAuth -> requireUploadAccess -> uploadRateLimiter -> multer (memoryStorage, <=10MB)
            ├─ Validate MIME (PDF, DOCX, TXT) & demo caps (<=2MB, <3 active docs)
            ├─ Compute scopeKey: 'demo-seed' (admin) | demoSessionId (demo) | userId (user)
            ├─ DocumentModel.create({ status: 'processing', ... })
            ├─ Respond 202 { id, filename, status: 'processing' }
            └─ Async fire-and-forget: ingestDocument(docId, buffer, mimeType, scope)
                 ├─ extractText(buffer, mimeType)  [pdf-parse | mammoth | utf-8]
                 ├─ chunkText(text)                [RecursiveCharacterTextSplitter: 1000 / 200]
                 ├─ embeddings.embed(batch[0..49]) [Gemini or Workers AI, 768-dim, withRetry]
                 ├─ ChunkModel.insertMany(...)
                 └─ DocumentModel.findByIdAndUpdate(docId, { status: 'ready', chunkCount })
                    (On error: ChunkModel.deleteMany({ documentId }) + status: 'error')
```

- Client (`AdminPage` / `DocumentsPanel`) polls `GET /api/documents` every `2000ms` while any document has `status === 'processing'`.

## 3. Document Preview Flow

```
Client (DocumentRow -> DocumentPreview)
  └─ GET /api/documents/:id/preview
       └─ requireAuth -> DocumentModel.findOne({ _id, ...buildDocumentScope(req.user) })
            ├─ 404 if not found / out of scope
            ├─ 409 if status !== 'ready'
            └─ ChunkModel.find({ documentId }).sort({ position: 1 })
                 └─ Join chunk.content with '\n\n', slice to 300,000 chars -> { id, filename, status, text, truncated }
```

## 4. RAG Question & Answer Flow

```
Client (ChatPage)
  └─ POST /api/conversations/chat { question, conversationId? }
       └─ requireAuth -> chatRateLimiter
            ├─ Validate non-empty question; if conversationId provided, verify ownership via buildConversationScope(req.user)
            ├─ answerQuestion(question, { scopeKeys: buildRetrievalScope(req.user) })
            │    ├─ retrieve(question, { k: 5, scopeKeys })
            │    │    ├─ embeddings.embedOne(question) -> 768-dim vector
            │    │    └─ ChunkModel.aggregate([
            │    │         $vectorSearch (index: 'chunk_vector_index', filter: scopeKey, numCandidates: 100, limit: 5),
            │    │         $lookup (from: 'documents'),
            │    │         $project (content, score, document.filename)
            │    │       ])
            │    ├─ If 0 chunks -> return { answer: NO_CONTEXT_RESPONSE, sources: [], grounded: false }
            │    ├─ llm.generate(buildGroundedPrompt(question, chunks))
            │    └─ If isNoContextResponse(answer) -> return { answer, sources: [], grounded: false }
            │       Else -> return { answer, sources: toSources(chunks), grounded: true }
            ├─ Only after successful generation:
            │    ├─ ConversationModel.create (if new)
            │    ├─ MessageModel.create (user)
            │    ├─ MessageModel.create (assistant + sources)
            │    └─ ConversationModel.findByIdAndUpdate(updatedAt)
            └─ Respond 200 { conversationId, message, grounded }
```

## 5. Demo Expiration & Cleanup Flow

- `cleanupExpiredDemoUploads` (`server/src/documents/cleanup.ts`) runs at server startup, every 15 minutes via `setInterval`, and on `POST /api/auth/demo`.
- Queries `DocumentModel` and `ConversationModel` where `demoSessionId` is non-empty and `createdAt < now - 2 hours`, then deletes associated `ChunkModel`, `DocumentModel`, `MessageModel`, and `ConversationModel` records.
