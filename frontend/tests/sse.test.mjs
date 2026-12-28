import assert from 'node:assert/strict'
import test from 'node:test'
import { readEventStream } from '../src/sse.ts'

function stream(parts) {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

test('decodes split UTF-8, CRLF, heartbeats, multiline data and combined events', async () => {
  const encoder = new TextEncoder()
  const first = encoder.encode(': heartbeat\r\nevent: output\r\ndata: {"text":\r\ndata: "學"}\r\n\r\n')
  const word = first.indexOf(0xe5)
  const last = encoder.encode('event: finished\ndata: {"saved":true}\n\n')
  const parts = [
    first.slice(0, word + 2), first.slice(word + 2, first.length - 1),
    new Uint8Array([first[first.length - 1], ...last]),
  ]
  const events = []
  await readEventStream(stream(parts), (event) => events.push(event))
  assert.equal(events.length, 2)
  assert.equal(events[0].event, 'output')
  assert.deepEqual(JSON.parse(events[0].data), { text: '學' })
  assert.deepEqual(JSON.parse(events[1].data), { saved: true })
})

test('does not deliver an incomplete event and rejects invalid UTF-8', async () => {
  const events = []
  await readEventStream(stream([new TextEncoder().encode('event: output\ndata: unfinished\n')]), (event) => {
    events.push(event)
  })
  assert.equal(events.length, 0)
  await assert.rejects(readEventStream(stream([new Uint8Array([0xe5, 0xad])]), () => {}))
})

test('rejects an oversized incomplete event', async () => {
  const payload = new TextEncoder().encode('data: ' + 'x'.repeat(2 * 1024 * 1024 + 1) + '\n')
  await assert.rejects(readEventStream(stream([payload]), () => {}), /大小限制/)
})
