import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChatApiError, createSession, getMessages, listSessions, sendMessage, stopRun,
  type ChatMessage, type ChatSession, type ChatStatus,
} from './chatApi'
import { readEventStream } from './sse'

type ChatEvent = {
  type: string
  session_id: string
  run_id: string
  sequence: number
  data: Record<string, unknown>
}

function parseChatEvent(name: string, value: string): ChatEvent {
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('事件格式無效。')
  const event = parsed as Record<string, unknown>
  if (
    typeof event.type !== 'string' || event.type !== name ||
    typeof event.session_id !== 'string' || typeof event.run_id !== 'string' ||
    typeof event.sequence !== 'number' || !Number.isInteger(event.sequence) ||
    typeof event.data !== 'object' || event.data === null || Array.isArray(event.data)
  ) throw new Error('事件格式無效。')
  return {
    type: event.type, session_id: event.session_id, run_id: event.run_id,
    sequence: event.sequence, data: event.data as Record<string, unknown>,
  }
}

function errorText(error: unknown): string {
  if (error instanceof ChatApiError || error instanceof Error) return error.message
  return '操作未能完成，請稍後重試。'
}

function message(
  id: string, runId: string, role: 'user' | 'assistant', content: string,
): ChatMessage {
  return {
    message_id: id, run_id: runId, role, content, status: role === 'assistant' ? 'pending' : null,
    truncated: false, error: null, usage: null, created_at: new Date().toISOString(),
  }
}

function statusLabel(status: string | null): string | null {
  switch (status) {
    case 'pending': return '準備中'
    case 'running': return '生成中'
    case 'succeeded': return '已完成'
    case 'failed': return '執行失敗'
    case 'cancelled': return '已取消'
    case 'timed_out': return '已超時'
    default: return null
  }
}

export default function ChatWorkspace() {
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [status, setStatus] = useState<ChatStatus>('idle')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [creating, setCreating] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const selectedRef = useRef<string | null>(null)
  const streamRef = useRef<AbortController | null>(null)

  const refreshSessions = useCallback(async () => {
    try {
      setSessions((await listSessions()).sessions)
    } catch (reason) {
      setError(errorText(reason))
    }
  }, [])

  const refreshHistory = useCallback(async (id: string, signal?: AbortSignal) => {
    const history = await getMessages(id, signal)
    if (selectedRef.current !== id) return
    setMessages(history.messages)
    setStatus(history.status)
    if (history.error) setError(`聊天目前不可繼續：${history.error}`)
  }, [])

  useEffect(() => { void refreshSessions() }, [refreshSessions])

  useEffect(() => {
    selectedRef.current = selected
    setMessages([])
    setStatus('idle')
    setSending(false)
    setStopping(false)
    setError(null)
    if (!selected) return
    const controller = new AbortController()
    setLoading(true)
    void refreshHistory(selected, controller.signal).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorText(reason))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => {
      controller.abort()
      streamRef.current?.abort()
      streamRef.current = null
    }
  }, [selected, refreshHistory])

  function chooseSession(id: string) {
    if (id === selectedRef.current) return
    streamRef.current?.abort()
    selectedRef.current = id
    setSelected(id)
  }

  async function newSession() {
    setCreating(true)
    try {
      const created = await createSession()
      await refreshSessions()
      chooseSession(created.session_id)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setCreating(false)
    }
  }

  async function send() {
    const id = selectedRef.current
    const content = draft
    if (!id || sending || loading || status !== 'idle') return
    if (!content.trim()) {
      setError('訊息不可為空白。')
      return
    }
    const controller = new AbortController()
    streamRef.current = controller
    setSending(true)
    setError(null)
    let accepted = false
    let finished = false
    let expectedSequence = 1
    let runId = ''
    let assistantId = ''
    try {
      const body = await sendMessage(id, content, controller.signal)
      await readEventStream(body, async (frame) => {
        const event = parseChatEvent(frame.event, frame.data)
        if (
          event.session_id !== id || event.sequence !== expectedSequence++ ||
          (runId !== '' && event.run_id !== runId) || finished
        ) throw new Error('事件順序或身份不符。')
        if (event.type === 'accepted') {
          if (
            accepted || event.sequence !== 1 ||
            typeof event.data.user_message_id !== 'string' ||
            typeof event.data.assistant_message_id !== 'string'
          ) throw new Error('接收確認格式無效。')
          const userMessageId = event.data.user_message_id
          accepted = true
          runId = event.run_id
          assistantId = event.data.assistant_message_id
          if (selectedRef.current !== id) return
          setDraft('')
          setStatus('running')
          setMessages((old) => [
            ...old,
            message(userMessageId, runId, 'user', content),
            message(assistantId, runId, 'assistant', ''),
          ])
          void refreshSessions()
        } else {
          if (!accepted) throw new Error('缺少接收確認。')
          if (event.type === 'started') {
            if (selectedRef.current === id) {
              setMessages((old) => old.map((item) => item.message_id === assistantId
                ? { ...item, status: 'running' } : item))
            }
          } else if (event.type === 'output') {
            if (typeof event.data.text !== 'string' || typeof event.data.truncated !== 'boolean') {
              throw new Error('輸出事件格式無效。')
            }
            const text = event.data.text
            const truncated = event.data.truncated
            if (selectedRef.current === id) {
              setMessages((old) => old.map((item) => item.message_id === assistantId
                ? { ...item, content: item.content + text, truncated: item.truncated || truncated }
                : item))
            }
          } else if (event.type === 'error') {
            if (typeof event.data.message !== 'string') throw new Error('錯誤事件格式無效。')
            if (selectedRef.current === id) setError(event.data.message)
          } else if (event.type === 'finished') {
            if (typeof event.data.saved !== 'boolean' || typeof event.data.status !== 'string') {
              throw new Error('結束事件格式無效。')
            }
            finished = true
            if (selectedRef.current === id && event.data.saved) {
              await refreshHistory(id)
            } else if (selectedRef.current === id) {
              setStatus('save_failed')
              setError('回覆未能保存，請稍後刷新；不要重複發送。')
            }
            void refreshSessions()
          } else if (event.type !== 'usage') {
            throw new Error('收到未知事件。')
          }
        }
      })
      if (!finished) throw new Error('連線中斷或狀態未知；請刷新歷史，不要自動重發。')
    } catch (reason) {
      if (!controller.signal.aborted && selectedRef.current === id) {
        setError(errorText(reason))
        try {
          const history = await getMessages(id)
          if (selectedRef.current === id) {
            setStatus(history.status)
            if (!accepted || history.status === 'idle' || history.status === 'blocked') {
              setMessages(history.messages)
            }
          }
        } catch {
          if (accepted) setStatus('running')
        }
      }
    } finally {
      controller.abort()
      if (streamRef.current === controller) streamRef.current = null
      if (selectedRef.current === id) {
        setSending(false)
        setStopping(false)
      }
    }
  }

  async function stop() {
    const id = selectedRef.current
    if (!id || stopping) return
    setStopping(true)
    try {
      const result = await stopRun(id)
      if (!result.accepted) {
        await refreshHistory(id)
        setStopping(false)
      } else if (!streamRef.current) {
        for (let attempt = 0; attempt < 30 && selectedRef.current === id; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 500))
          const history = await getMessages(id)
          if (selectedRef.current !== id) return
          setStatus(history.status)
          if (history.status !== 'running') {
            setMessages(history.messages)
            if (history.error) setError(`聊天目前不可繼續：${history.error}`)
            setStopping(false)
            void refreshSessions()
            return
          }
        }
        if (selectedRef.current === id) {
          setStopping(false)
          setError('停止狀態尚未確認，請稍後手動刷新。')
        }
      }
    } catch (reason) {
      setStopping(false)
      setError(errorText(reason))
    }
  }

  async function refresh() {
    if (!selected) return
    try {
      await refreshHistory(selected)
      await refreshSessions()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  return (
    <>
      <aside className="agent-rail surface" aria-label="聊天會話">
        <div className="section-heading">
          <div><p className="eyebrow">你的助手</p><h2>聊天</h2></div>
          <button type="button" className="chat-action" onClick={() => void newSession()} disabled={creating}>
            新建
          </button>
        </div>
        <div className="chat-session-list">
          {sessions.length === 0 && <p className="muted-copy">尚無聊天，請新建會話。</p>}
          {sessions.map((session) => (
            <button
              type="button" key={session.session_id}
              className={`chat-session${selected === session.session_id ? ' is-selected' : ''}`}
              onClick={() => chooseSession(session.session_id)}
            >
              <span>{session.title}</span><small>{session.status}</small>
            </button>
          ))}
        </div>
        <div className="rail-bottom">
          <span className="avatar avatar-soft">S</span>
          <span><strong>本地開發</strong><small>固定 Agent</small></span>
        </div>
      </aside>
      <section className="work-area surface" aria-label="聊天">
        <div className="work-topline">
          <div className="work-title">
            <span className="agent-symbol large">✦</span>
            <div><h2>SuperAgent</h2><p>{selected ? `狀態：${stopping ? '停止中' : status}` : '選擇或新建聊天'}</p></div>
          </div>
          <button className="chat-action" type="button" onClick={() => void refresh()} disabled={!selected}>
            刷新
          </button>
        </div>
        <div className="chat-messages" aria-live="polite">
          {!selected && <div className="welcome"><h2>讓想法，成為下一步</h2><p className="welcome-copy">新建聊天以開始。</p></div>}
          {selected && messages.length === 0 && <p className="muted-copy">輸入訊息，開始這段聊天。</p>}
          {messages.map((item) => (
            <article key={item.message_id} className={`chat-message chat-${item.role}`}>
              <strong>{item.role === 'user' ? '你' : 'SuperAgent'}</strong>
              <p>{item.content || (item.status === 'pending' || item.status === 'running' ? '正在準備回覆…' : '')}</p>
              {item.role === 'assistant' && statusLabel(item.status) && <small>{statusLabel(item.status)}</small>}
              {item.truncated && <small>回覆已截斷</small>}
              {item.error && <small>執行狀態：{item.error}</small>}
              {item.usage && <small>用量來源：{item.usage.source ?? '未知'}；輸入 {item.usage.input_tokens ?? '未知'}，輸出 {item.usage.output_tokens ?? '未知'}</small>}
            </article>
          ))}
        </div>
        {error && <div className="chat-error" role="alert">{error}</div>}
        <div className="composer">
          <textarea
            rows={2} aria-label="聊天訊息" placeholder="輸入訊息……"
            value={draft} onChange={(event) => setDraft(event.target.value)}
            disabled={!selected || sending || loading || status !== 'idle'}
          />
          <div className="composer-footer">
            <span className="muted-copy">回覆由所選服務端 CLI 產生</span>
            {sending && status === 'idle' ? (
              <button type="button" className="chat-action" disabled>發送中…</button>
            ) : sending || status === 'running' ? (
              <button type="button" className="chat-action" onClick={() => void stop()} disabled={stopping}>
                {stopping ? '停止中…' : '停止'}
              </button>
            ) : (
              <button type="button" className="chat-action" onClick={() => void send()} disabled={!selected || loading || status !== 'idle'}>
                發送
              </button>
            )}
          </div>
        </div>
      </section>
    </>
  )
}
