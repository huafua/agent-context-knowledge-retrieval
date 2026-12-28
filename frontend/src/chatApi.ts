export type ChatStatus = 'idle' | 'running' | 'save_failed' | 'blocked'

export type ChatSession = {
  session_id: string
  title: string
  status: ChatStatus
  error: string | null
  updated_at: string
}

export type ChatMessage = {
  message_id: string
  run_id: string
  role: 'user' | 'assistant'
  content: string
  status: string | null
  truncated: boolean
  error: string | null
  usage: {
    input_tokens: number | null
    output_tokens: number | null
    cache_read_tokens: number | null
    cache_write_tokens: number | null
    source: string | null
    cost: number | null
    currency: string | null
    cost_source: string | null
  } | null
  created_at: string
}

export type ChatHistory = {
  session_id: string
  status: ChatStatus
  error: string | null
  messages: ChatMessage[]
}

type ApiResponse<T> = { code: string; message: string; data: T; request_id: string }

export class ChatApiError extends Error {
  constructor(readonly status: number) {
    super(status === 409
      ? '此聊天正在執行或已被阻止，請刷新狀態。'
      : status === 422 ? '訊息不可為空白或超過服務端上限。'
      : status === 404 ? '聊天功能未啟用或會話不存在。' : '請求未能完成，請稍後重試。')
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) throw new ChatApiError(response.status)
  const body: ApiResponse<T> = await response.json()
  if (body.code !== 'OK' || body.data === undefined) throw new Error('後端回應格式無效。')
  return body.data
}

const root = '/api/v1/chat/sessions'
const jsonHeaders = { 'Content-Type': 'application/json' }

export function listSessions(): Promise<{ sessions: ChatSession[] }> {
  return request(root)
}

export function createSession(): Promise<{ session_id: string }> {
  return request(root, { method: 'POST', headers: jsonHeaders, body: '{}' })
}

export function getMessages(sessionId: string, signal?: AbortSignal): Promise<ChatHistory> {
  return request(`${root}/${encodeURIComponent(sessionId)}/messages`, { signal })
}

export function stopRun(sessionId: string): Promise<{ accepted: boolean; status: string }> {
  return request(`${root}/${encodeURIComponent(sessionId)}/stop`, {
    method: 'POST', headers: jsonHeaders, body: '{}',
  })
}

export async function sendMessage(
  sessionId: string, content: string, signal: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetch(`${root}/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: { ...jsonHeaders, Accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
    signal,
  })
  if (!response.ok) throw new ChatApiError(response.status)
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('後端沒有返回事件串流。')
  }
  return response.body
}
