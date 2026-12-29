import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api/client'
import { useAuth } from '../auth/AuthContext'
import { ChatMessage, type ChatMessageData } from '../components/ChatMessage'
import { ConversationSidebar, type ConversationSummary } from '../components/ConversationSidebar'
import { DocumentPreview } from '../components/DocumentPreview'
import type { DocumentSummary } from '../components/DocumentRow'
import { DocumentsPanel } from '../components/DocumentsPanel'
import type { SourceRef } from '../components/SourceChips'
import { IconClose, IconFile, IconMenu, IconMessage, IconSend } from '../components/Icon'

const MAX_SELECTED_DOCUMENTS = 5

export function ChatPage() {
  const { isDemo, user } = useAuth()
  const [conversations, setConversations] = useState<ConversationSummary[]>([])
  const [conversationsLoading, setConversationsLoading] = useState(true)
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null)
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<string[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessageData[]>([])
  const [question, setQuestion] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sidebarTab, setSidebarTab] = useState<'chats' | 'documents'>('chats')
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [citationSource, setCitationSource] = useState<SourceRef | null>(null)
  const [retrievalOpen, setRetrievalOpen] = useState(false)
  const [retrievalMode, setRetrievalMode] = useState<'hybrid' | 'vector' | 'keyword'>('hybrid')
  const [retrievalTopK, setRetrievalTopK] = useState<number>(5)
  const [retrievalRerank, setRetrievalRerank] = useState<'heuristic' | 'llm' | 'none'>('heuristic')
  const mobileNavToggleRef = useRef<HTMLButtonElement>(null)

  // Match the same Escape-to-close and focus-return behavior as the document
  // preview dialog, so every overlay in the app closes the same way for
  // keyboard users instead of only the backdrop click working here.
  useEffect(() => {
    if (!mobileNavOpen) return
    const toggleButton = mobileNavToggleRef.current
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setMobileNavOpen(false)
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('keydown', closeOnEscape)
      toggleButton?.focus()
    }
  }, [mobileNavOpen])

  useEffect(() => {
    api
      .get('/api/conversations')
      .then(setConversations)
      .catch(() => setError('Could not load your conversations. Refresh to try again.'))
      .finally(() => setConversationsLoading(false))

    api
      .get('/api/documents')
      .then((docs: DocumentSummary[]) => setDocuments(docs))
      .catch(() => {
        // Non-fatal: chat still works without the local document lookup cache.
      })
  }, [])

  const handleDocumentsLoaded = useCallback((docs: DocumentSummary[]) => {
    setDocuments(docs)
  }, [])

  function toggleDocumentSelection(docId: string) {
    setSelectedDocumentIds((prev) => {
      if (prev.includes(docId)) return prev.filter((id) => id !== docId)
      if (prev.length >= MAX_SELECTED_DOCUMENTS) return prev
      return [...prev, docId]
    })
  }

  function removeSelectedDocument(docId: string) {
    setSelectedDocumentIds((prev) => prev.filter((id) => id !== docId))
  }

  function clearSelectedDocuments() {
    setSelectedDocumentIds([])
  }

  async function loadConversations() {
    setConversations(await api.get('/api/conversations'))
  }

  async function handleConversationDeleted(id: string) {
    if (activeId === id) {
      setActiveId(null)
      setMessages([])
      setSelectedDocumentIds([])
    }
    await loadConversations()
  }

  async function openConversation(id: string) {
    setActiveId(id)
    setError(null)
    setMobileNavOpen(false)
    try {
      const convo = await api.get(`/api/conversations/${id}`)
      setMessages(convo.messages)
      setSelectedDocumentIds(Array.isArray(convo.selectedDocumentIds) ? convo.selectedDocumentIds : [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open that conversation.')
    }
  }

  function newChat() {
    setActiveId(null)
    setMessages([])
    setSelectedDocumentIds([])
    setError(null)
    setMobileNavOpen(false)
  }

  async function send(e: React.FormEvent) {
    e.preventDefault()
    const q = question.trim()
    if (!q) return

    const optimisticId = `local-${Date.now()}`
    setQuestion('')
    setError(null)
    setBusy(true)
    setMessages((prev) => [...prev, { id: optimisticId, role: 'user', content: q, sources: [] }])

    try {
      const payload: {
        question: string
        conversationId: string | null
        documentIds?: string[]
        retrieval?: { mode: 'hybrid' | 'vector' | 'keyword'; topK: number; rerank: 'heuristic' | 'llm' | 'none' }
      } = {
        question: q,
        conversationId: activeId,
      }
      if (activeId !== null || selectedDocumentIds.length > 0) {
        payload.documentIds = selectedDocumentIds
      }
      if (retrievalMode !== 'hybrid' || retrievalTopK !== 5 || retrievalRerank !== 'heuristic') {
        payload.retrieval = { mode: retrievalMode, topK: retrievalTopK, rerank: retrievalRerank }
      }
      const res = await api.post('/api/conversations/chat', payload)
      setMessages((prev) => [...prev, { ...res.message, grounded: res.grounded }])
      if (Array.isArray(res.selectedDocumentIds)) {
        setSelectedDocumentIds(res.selectedDocumentIds)
      }
      if (!activeId) {
        setActiveId(res.conversationId)
        await loadConversations()
      }
    } catch (e) {
      // Roll back the optimistic message and restore the draft, so a failed
      // send (rate limited or otherwise) never leaves an orphan question
      // sitting in the thread with no reply and no way to retry it as-is.
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId))
      setQuestion(q)
      if (!(e instanceof ApiError && e.status === 429)) {
        setError(e instanceof Error ? e.message : 'Could not get an answer. Please try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  const showTabs = isDemo || user?.role === 'user'
  const prompts = isDemo
    ? [
        'How many paid holiday days do full-time employees receive?',
        'What is the warranty period for a Northwind Robotics unit?',
        'How long does standard shipping take?',
      ]
    : ['What are the key facts in my documents?', 'Which requirements are stated in the documents?', 'What dates or deadlines are mentioned?']

  return (
    <div className="chat-shell">
      <button
        ref={mobileNavToggleRef}
        className="mobile-nav-toggle"
        onClick={() => setMobileNavOpen(true)}
        aria-label="Open menu"
        aria-expanded={mobileNavOpen}
      >
        <IconMenu />
      </button>

      {mobileNavOpen && <div className="nav-backdrop" onClick={() => setMobileNavOpen(false)} />}

      <aside
        className={`sidebar${mobileNavOpen ? ' open' : ''}`}
        {...(mobileNavOpen ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Workspace menu' } : {})}
      >
        <button className="icon-button sidebar-close" onClick={() => setMobileNavOpen(false)} aria-label="Close menu">
          <IconClose />
        </button>
        {showTabs && (
          <div className="sidebar-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={sidebarTab === 'chats'}
              className={sidebarTab === 'chats' ? 'active' : ''}
              onClick={() => setSidebarTab('chats')}
            >
              <IconMessage />
              Chats
            </button>
            <button
              role="tab"
              aria-selected={sidebarTab === 'documents'}
              className={sidebarTab === 'documents' ? 'active' : ''}
              onClick={() => setSidebarTab('documents')}
            >
              <IconFile />
              Documents
            </button>
          </div>
        )}

        {sidebarTab === 'chats' || !showTabs ? (
          <ConversationSidebar
            conversations={conversations}
            activeId={activeId}
            loading={conversationsLoading}
            onSelect={openConversation}
            onNew={newChat}
            onDeleted={handleConversationDeleted}
          />
        ) : (
          <DocumentsPanel
            isDemo={isDemo}
            selectedDocumentIds={selectedDocumentIds}
            onToggleDocument={toggleDocumentSelection}
            onDocumentsLoaded={handleDocumentsLoaded}
          />
        )}
      </aside>

      <section className="chat-main">
        <div className="chat-main-head">
          <div>
            <span className="section-label">Evidence-first workspace</span>
            <h1>{activeId ? 'Continue the conversation' : 'Ask your documents'}</h1>
          </div>
          <div className="chat-head-actions">
            <button
              type="button"
              className="retrieval-toggle-btn"
              aria-expanded={retrievalOpen}
              onClick={() => setRetrievalOpen((v) => !v)}
            >
              Search: {retrievalMode} · top {retrievalTopK}
            </button>
            <span className="evidence-pill"><span className="evidence-dot" /> Sources stay visible</span>
          </div>
        </div>
        {retrievalOpen && (
          <div className="retrieval-settings-bar" aria-label="Retrieval settings">
            <label>
              <span>Mode</span>
              <select
                value={retrievalMode}
                onChange={(e) => setRetrievalMode(e.target.value as 'hybrid' | 'vector' | 'keyword')}
              >
                <option value="hybrid">Hybrid (default)</option>
                <option value="vector">Vector only</option>
                <option value="keyword">Keyword only</option>
              </select>
            </label>
            <label>
              <span>Top-K</span>
              <select
                value={retrievalTopK}
                onChange={(e) => setRetrievalTopK(Number(e.target.value))}
              >
                <option value={3}>3 chunks</option>
                <option value={5}>5 chunks (default)</option>
                <option value={8}>8 chunks</option>
                <option value={10}>10 chunks</option>
              </select>
            </label>
            <label>
              <span>Rerank</span>
              <select
                value={retrievalRerank}
                onChange={(e) => setRetrievalRerank(e.target.value as 'heuristic' | 'llm' | 'none')}
              >
                <option value="heuristic">Heuristic (default)</option>
                <option value="llm">LLM</option>
                <option value="none">None</option>
              </select>
            </label>
          </div>
        )}
        <div className="messages">
          {messages.length === 0 && (
            <div className="chat-empty">
              <div className="chat-empty-mark" aria-hidden="true">
                <IconMessage className="chat-empty-icon" />
              </div>
              <h2>Start with one clear question.</h2>
              <p className="muted">
                DocuIQ searches the files in your workspace, then shows the passages behind its answer. If the
                answer is not there, it will say so.
              </p>
              <div className="prompt-grid" aria-label="Question ideas">
                {prompts.map((prompt) => (
                  <button type="button" key={prompt} onClick={() => setQuestion(prompt)}>
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) => (
            <ChatMessage key={m.id} message={m} onOpenSource={setCitationSource} />
          ))}
          {busy && (
            <div className="message message-assistant message-pending">
              <span className="typing-indicator" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span className="sr-only">Searching the documents</span>
            </div>
          )}
        </div>

        {error && (
          <p className="field-error field-error-banner" role="alert">
            {error}
          </p>
        )}

        {selectedDocumentIds.length > 0 && (
          <div className="selected-docs-bar" aria-label="Selected documents filter">
            <span className="selected-docs-label">
              Searching {selectedDocumentIds.length} of {MAX_SELECTED_DOCUMENTS} selected:
            </span>
            <div className="selected-docs-pills">
              {selectedDocumentIds.map((docId) => {
                const match = documents?.find((d) => d.id === docId)
                const unavailable = documents !== null && (!match || match.status !== 'ready')
                const label = match ? match.filename : documents === null ? 'Loading…' : 'Unavailable document'
                return (
                  <span
                    key={docId}
                    className={`selected-doc-pill${unavailable ? ' unavailable' : ''}`}
                    title={unavailable ? 'This document was deleted or is no longer ready.' : label}
                  >
                    <span className="selected-doc-pill-name">{label}</span>
                    <button
                      type="button"
                      className="selected-doc-pill-remove"
                      aria-label={`Remove ${label} from filter`}
                      onClick={() => removeSelectedDocument(docId)}
                    >
                      <IconClose />
                    </button>
                  </span>
                )
              })}
              <button type="button" className="selected-docs-clear" onClick={clearSelectedDocuments}>
                Clear
              </button>
            </div>
          </div>
        )}

        <form onSubmit={send} className="composer">
          <label className="composer-label" htmlFor="question-input">Ask your documents</label>
          <input
            id="question-input"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Try a question about the files in this workspace"
            disabled={busy}
            aria-label="Your question"
          />
          <button type="submit" disabled={busy || !question.trim()} aria-label="Send">
            <IconSend />
          </button>
        </form>
      </section>

      {citationSource && (
        <DocumentPreview
          doc={{ id: citationSource.documentId, filename: citationSource.filename }}
          highlightTarget={{
            chunkId: citationSource.chunkId,
            pageNumber: citationSource.pageNumber,
            snippet: citationSource.snippet,
          }}
          onClose={() => setCitationSource(null)}
        />
      )}
    </div>
  )
}
