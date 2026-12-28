# DocuIQ — AI Document Intelligence Platform

**Product Requirements Document (PRD)**

Version: 1.0  
Project: Existing DocuIQ codebase enhancement  
Development tool: Google Antigravity

## 1. Product Overview

DocuIQ is an AI-powered document intelligence platform that enables users to upload documents, ask natural-language questions, retrieve relevant evidence, compare documents, generate summaries and reports, and evaluate AI answer quality.

The objective is to evolve the existing RAG application into a complete document intelligence product.

This is an enhancement of an existing codebase, NOT a greenfield project.

## 2. Existing Technology Stack

- Frontend: React, Vite, TypeScript
- Backend: Node.js, Express, TypeScript
- Database: MongoDB Atlas
- Vector Search: MongoDB Atlas Vector Search
- LLM: Google Gemini
- RAG framework: LangChain.js
- Authentication: Existing JWT implementation

Keep the existing technology stack unless a genuine technical limitation requires a change.

## 3. Non-Negotiable Engineering Rules

1. Inspect the entire existing architecture before modifying code.
2. Preserve all working authentication and RAG functionality.
3. Do not rewrite the application from scratch.
4. Do not introduce Docker.
5. Reuse existing Gemini, MongoDB and embedding providers.
6. Never expose API keys, JWT secrets or database credentials.
7. Never return another user's documents or retrieved chunks.
8. Every document query must respect user ownership and workspace permissions.
9. Do not create fake demo metrics or hardcoded production statistics.
10. Do not fabricate document citations, page numbers or evidence.
11. Use modular TypeScript code and proper error handling.
12. Keep frontend and backend responsibilities separate.
13. Avoid unnecessary dependencies and heavyweight local models.
14. Do not remove existing features without approval.
15. Run relevant tests and production builds after every phase.

## 4. Feature Requirements

### F01 — Smart Citation & Evidence Viewer

Purpose: Make AI responses transparent and verifiable.

Requirements:
- Return source document metadata with each answer.
- Show filename, page number when available, and cited text.
- Support multiple citations per answer.
- Highlight relevant passages in the document viewer.
- Clicking a citation navigates to the corresponding document location.
- Clearly identify insufficient evidence.
- Validate citation references against stored chunks.

Acceptance criteria:
- Every citation points to an actual source chunk.
- Invalid references are rejected.
- Missing page metadata is displayed as unavailable, never invented.
- Users cannot access citations belonging to another user.

### F02 — Automatic Document Summary

Purpose: Generate structured summaries of uploaded documents.

Requirements:
- Short summary.
- Detailed summary.
- Key points.
- Important dates.
- Names and entities.
- Definitions and important terms.
- Summary generation status.
- PDF export.

Technical requirements:
- Support long documents through chunk-based or hierarchical summarization.
- Avoid exceeding model token limits.
- Store summaries with document ownership.
- Allow regeneration when a document changes.

Acceptance criteria:
- Summary is grounded in the source document.
- Large documents are processed without sending the entire document in one oversized request.
- Failed generation displays a useful error.

### F03 — Multi-Document Reasoning

Purpose: Answer questions using multiple selected documents.

Requirements:
- Allow users to select multiple documents.
- Search relevant chunks across selected documents.
- Combine evidence from different sources.
- Identify conflicting information.
- Show source-specific citations.
- Explain when evidence is insufficient.

Acceptance criteria:
- Answers include the relevant sources.
- Conflicting information is not silently merged.
- Retrieval respects document ownership and selection.
- Empty retrieval returns an insufficient-context response.

### F04 — Hybrid Search and Reranking

Purpose: Improve document retrieval quality.

Requirements:
- Semantic vector search.
- Keyword-based search.
- Combine retrieval results using a ranking strategy.
- Remove duplicate chunks.
- Apply reranking.
- Apply workspace and ownership filters.
- Return configurable top-K relevant chunks.

Technical considerations:
- Inspect existing MongoDB Atlas Vector Search implementation first.
- Preserve the existing embedding dimensions.
- Keep embedding generation consistent for indexing and querying.
- Avoid unnecessary embedding regeneration.
- Make retrieval strategy configurable.

Acceptance criteria:
- Vector and keyword retrieval work independently.
- Combined retrieval returns ranked results.
- Duplicate chunks are removed.
- Search cannot cross user or workspace boundaries.

### F05 — AI Document Comparison

Purpose: Identify meaningful differences between two documents.

Requirements:
- Select two documents.
- Extract relevant sections from both.
- Identify added information.
- Identify removed information.
- Identify modified information.
- Compare dates, numbers, policies and conditions.
- Provide side-by-side comparison.
- Cite both original documents.
- Generate a structured change summary.

Output structure:
1. Comparison overview.
2. Important changes.
3. Added information.
4. Removed information.
5. Modified information.
6. Supporting evidence.
7. Limitations or uncertain findings.

Acceptance criteria:
- Each identified change includes evidence from the source documents.
- Both documents are cited.
- Unsupported differences are not presented as facts.
- Large documents are processed in manageable sections.

### F06 — Document Intelligence Dashboard

Purpose: Provide an overview of a user's document workspace.

Requirements:
- Total documents.
- Processed documents.
- Failed documents.
- Total questions.
- Recent activity.
- Frequently discussed topics.
- Average query latency.
- Query success statistics.
- Document search and filters.

Acceptance criteria:
- All statistics come from real database records.
- Dashboard respects user ownership.
- Empty states are supported.
- Loading and error states are implemented.
- Statistics update when underlying data changes.

### F07 — AI Report Generator

Purpose: Generate structured reports using uploaded documents.

Requirements:
- Generate reports from one or multiple documents.
- Custom report title.
- Executive summary.
- Key findings.
- Important observations.
- Evidence and source references.
- Structured sections.
- PDF export.
- Report history.

Acceptance criteria:
- Reports contain source-backed information.
- Citations remain traceable.
- Users can only access their own reports.
- PDF export preserves formatting.
- Failed report generation can be retried.

### F08 — RAG Evaluation Dashboard

Purpose: Evaluate the quality of retrieval and generated answers.

Requirements:
- Create and manage evaluation datasets.
- Store test questions and expected relevant source chunks.
- Run evaluation against the existing RAG pipeline.
- Calculate Retrieval Recall@K.
- Calculate answer groundedness using a defined evaluation method.
- Measure response latency.
- Track query failures.
- Compare historical evaluation runs.
- Display results using charts and tables.

Acceptance criteria:
- Metrics are calculated from actual evaluation runs.
- Every evaluation run records its dataset and configuration.
- Historical runs can be compared.
- Empty datasets and failed runs are handled.
- Never display fabricated improvement percentages.

## 5. User Experience Requirements

Build a professional, responsive SaaS interface.

Required application areas:
- Dashboard
- Document Workspace
- Document Viewer
- AI Chat
- Document Comparison
- Summaries
- Reports
- RAG Evaluation
- Settings

Design principles:
- Consistent spacing and typography.
- Clear visual hierarchy.
- Accessible forms and controls.
- Responsive layouts.
- Loading skeletons.
- Empty states.
- Error states.
- Toast notifications.
- Reusable components.
- Avoid unnecessary animations.

Do not redesign existing working pages without first understanding the current design system.

## 6. Security Requirements

- Enforce authentication on protected routes.
- Verify ownership on every document operation.
- Validate document IDs on the server.
- Validate request bodies.
- Protect against unauthorized cross-workspace retrieval.
- Never expose secrets to the frontend.
- Do not trust document IDs supplied by the client without authorization checks.
- Avoid logging sensitive document content or credentials.
- Keep existing rate limiting where applicable.

## 7. Testing Requirements

For every feature:
- Unit tests for core logic.
- Integration tests for APIs.
- Authorization tests.
- Validation and error-handling tests.
- Frontend interaction tests where practical.
- Regression tests for existing login, upload, ingestion and chat flows.

Build commands:
- Client: `npm run build`
- Server: `npm run build`

Also verify the existing local development workflow.

## 8. Implementation Strategy

Implement in separate phases:

Phase 0: Architecture audit and preparation.

Phase 1: Smart Citation & Evidence Viewer.

Phase 2: Automatic Document Summary.

Phase 3: Multi-Document Reasoning.

Phase 4: Hybrid Search and Reranking.

Phase 5: AI Document Comparison.

Phase 6: Document Intelligence Dashboard.

Phase 7: AI Report Generator.

Phase 8: RAG Evaluation Dashboard.

Do not start a new phase until the previous phase passes its acceptance criteria.

## 9. Definition of Done

A feature is complete only when:

- Backend implementation is complete.
- Frontend integration is complete.
- Database changes are compatible with existing data.
- Authentication and authorization are verified.
- Error and loading states work.
- Relevant automated tests pass.
- Client production build passes.
- Server production build passes.
- Existing functionality remains operational.
- Implementation is documented.

## 10. Final Product Goal

DocuIQ should become a reliable AI Document Intelligence Platform rather than a basic document chatbot.

The final product must demonstrate:
- Grounded AI responses.
- Verifiable evidence.
- Multi-document reasoning.
- Intelligent document comparison.
- Structured report generation.
- Measurable RAG quality.
- Secure multi-user document workspaces.
