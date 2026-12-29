/** Reads a server-sent event response, calling onEvent with each event's name and data until the stream ends. */
export async function readEvents(res: Response, onEvent: (type: string, data: Record<string, unknown>) => void): Promise<void> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += value
    const parts = buffer.split('\n\n')
    buffer = parts.pop()!
    for (const part of parts) {
      const type = /^event: (.+)$/m.exec(part)?.[1]
      const data = /^data: (.+)$/m.exec(part)?.[1]
      if (type && data) onEvent(type, JSON.parse(data)) // anything else is a keep-alive comment
    }
  }
}
