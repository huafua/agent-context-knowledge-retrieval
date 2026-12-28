export type ServerEvent = {
  event: string
  data: string
}

export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ServerEvent) => void | Promise<void>,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let event = ''
  let data: string[] = []
  let dataLength = 0
  const maxEventCharacters = 2 * 1024 * 1024

  async function lineReceived(line: string) {
    if (line === '') {
      if (data.length > 0) await onEvent({ event: event || 'message', data: data.join('\n') })
      event = ''
      data = []
      dataLength = 0
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const name = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (name === 'event') event = value
    if (name === 'data') {
      dataLength += value.length + 1
      if (dataLength > maxEventCharacters) throw new Error('事件超過大小限制。')
      data.push(value)
    }
  }

  async function process(text: string) {
    buffer += text
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      let line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      await lineReceived(line)
      newline = buffer.indexOf('\n')
    }
    if (buffer.length > maxEventCharacters) throw new Error('事件超過大小限制。')
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      await process(decoder.decode(value, { stream: true }))
    }
    await process(decoder.decode())
  } finally {
    reader.releaseLock()
  }
}
