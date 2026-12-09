import WebSocket from 'ws'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'

jest.mock('ws')

const MockWebSocket = WebSocket as jest.MockedClass<typeof WebSocket>

beforeEach(() => {
  MockWebSocket.mockClear()
  MockWebSocket.mockReturnValue({
    on: jest.fn(),
    send: jest.fn(),
    terminate: jest.fn()
  } as unknown as WebSocket)
})

describe('S2WebSocketTransport - headers', () => {
  it('passes Authorization header as second WebSocket constructor argument', () => {
    const transport = new S2WebSocketTransport({
      url: 'wss://example.com/s2',
      headers: { Authorization: 'Basic dXNlcjpwYXNz' }
    })
    transport.connect()

    expect(MockWebSocket.mock.calls[0]).toHaveLength(2)
    expect(MockWebSocket.mock.calls[0][1]).toEqual({
      headers: { Authorization: 'Basic dXNlcjpwYXNz' }
    })
  })

  it('passes no options argument when headers are not provided', () => {
    const transport = new S2WebSocketTransport({ url: 'ws://example.com/s2' })
    transport.connect()

    expect(MockWebSocket.mock.calls[0]).toHaveLength(1)
  })

  it('preserves other headers alongside Authorization', () => {
    const transport = new S2WebSocketTransport({
      url: 'ws://example.com/s2',
      headers: { Authorization: 'Bearer token', 'X-Custom': 'value' }
    })
    transport.connect()

    expect(MockWebSocket.mock.calls[0][1]).toEqual({
      headers: { Authorization: 'Bearer token', 'X-Custom': 'value' }
    })
  })
})

describe('S2WebSocketTransport - resolveConnection', () => {
  it('connects to the URL and options it resolves for each attempt', async () => {
    const transport = new S2WebSocketTransport({
      url: 'https://cem.local/pairing/',
      resolveConnection: async () => ({ url: 'wss://cem.local/ws', options: { headers: { Authorization: 'Bearer once' } } })
    })
    transport.connect()
    await new Promise(resolve => setImmediate(resolve))

    expect(MockWebSocket.mock.calls[0]).toEqual(['wss://cem.local/ws', { headers: { Authorization: 'Bearer once' } }])
  })

  it('reports a failed resolve as an error and tries again later', async () => {
    jest.useFakeTimers()
    const resolveConnection = jest.fn().mockRejectedValue(new Error('CEM unreachable'))
    const transport = new S2WebSocketTransport({ url: 'https://cem.local/pairing/', reconnectInterval: 1000, resolveConnection })
    const errors: string[] = []
    transport.on('error', (err: Error) => errors.push(err.message))
    transport.connect()
    await Promise.resolve()
    await Promise.resolve()
    expect(errors).toEqual(['CEM unreachable'])

    jest.advanceTimersByTime(1000)
    expect(resolveConnection).toHaveBeenCalledTimes(2)
    transport.disconnect()
    jest.useRealTimers()
  })

  it('reports a URL the WebSocket constructor rejects as an error, not an unhandled rejection', async () => {
    MockWebSocket.mockImplementationOnce(() => { throw new SyntaxError('Invalid URL: wss://%') })
    const transport = new S2WebSocketTransport({
      url: 'https://cem.local/pairing/',
      reconnectInterval: 60000,
      resolveConnection: async () => ({ url: 'wss://%', options: {} })
    })
    const errors: string[] = []
    transport.on('error', (err: Error) => errors.push(err.message))
    transport.connect()
    await new Promise(resolve => setImmediate(resolve))

    expect(errors).toEqual(['Invalid URL: wss://%'])
    transport.disconnect()
  })

  it('opens one connection when reconnected while a resolve is pending', async () => {
    const resolves: Array<() => void> = []
    const transport = new S2WebSocketTransport({
      url: 'https://cem.local/pairing/',
      resolveConnection: () => new Promise((resolve) => resolves.push(() => resolve({ url: 'wss://cem.local/ws', options: {} })))
    })
    transport.connect()
    transport.disconnect()
    transport.connect()
    resolves.forEach((resolve) => resolve())
    await new Promise(resolve => setImmediate(resolve))

    expect(MockWebSocket).toHaveBeenCalledTimes(1)
    transport.disconnect()
  })
})
