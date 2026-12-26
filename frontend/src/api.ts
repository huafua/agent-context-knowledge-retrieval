type ApiResponse<T> = {
  code: string
  message: string
  data: T
  request_id: string
}

type ReadyState = {
  status: 'ready' | 'not_ready'
  database: 'up' | 'down'
}

function isReadyResponse(value: unknown): value is ApiResponse<ReadyState> {
  if (typeof value !== 'object' || value === null) return false
  const body = value as Record<string, unknown>
  if (
    typeof body.code !== 'string' ||
    typeof body.message !== 'string' ||
    typeof body.request_id !== 'string' ||
    typeof body.data !== 'object' ||
    body.data === null
  ) {
    return false
  }
  const data = body.data as Record<string, unknown>
  return (
    (data.status === 'ready' || data.status === 'not_ready') &&
    (data.database === 'up' || data.database === 'down')
  )
}

export type ServiceStatus =
  | { kind: 'loading' }
  | { kind: 'ready'; requestId: string }
  | { kind: 'unavailable'; message: string }

export async function getReadyStatus(): Promise<ServiceStatus> {
  let response: Response
  try {
    response = await fetch('/api/v1/health/ready', {
      headers: { Accept: 'application/json' },
    })
  } catch {
    return { kind: 'unavailable', message: '無法連接後端服務，請確認服務已啟動。' }
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { kind: 'unavailable', message: '後端回應格式無效，請稍後重試。' }
  }

  if (!isReadyResponse(body)) {
    return { kind: 'unavailable', message: '後端回應格式無效，請稍後重試。' }
  }

  if (
    response.ok &&
    body.code === 'OK' &&
    body.data.status === 'ready' &&
    body.data.database === 'up'
  ) {
    return { kind: 'ready', requestId: body.request_id }
  }

  return {
    kind: 'unavailable',
    message:
      body.code === 'DEPENDENCY_UNAVAILABLE'
        ? '資料庫尚未就緒，請確認資料庫服務後重試。'
        : '服務目前不可用，請稍後重試。',
  }
}
