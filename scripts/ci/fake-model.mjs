#!/usr/bin/env node
// 假模型：OpenAI 兼容 /v1/chat/completions，SSE 单轮应答。
// 记录收到的 messages 与 offeredTools，供 headless-e2e 断言注入块。
import { createServer } from 'node:http'

export function startFakeModel() {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (p) => { body += p })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* keep empty */ }
      const entry = {
        url: req.url,
        messages: parsed.messages ?? [],
        offeredTools: (parsed.tools ?? []).map((t) => t?.function?.name).filter(Boolean),
      }
      requests.push(entry)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const id = 'chatcmpl-e2e'
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'E2E 收到，本轮注入已确认。' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}
