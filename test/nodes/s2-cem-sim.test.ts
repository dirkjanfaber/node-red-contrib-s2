import registerNode from '../../src/nodes/s2-cem-sim/index'
import { S2CemSimulator } from '../../src/lib/s2/cem-simulator'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'
import { makeHandshake } from '../../src/lib/s2/messages'

jest.setTimeout(10_000)

function setupNode (config: Record<string, unknown>) {
  const handlers: Record<string, (...args: unknown[]) => void> = {}
  const node: Record<string, jest.Mock | string> = {
    id: 'sim-node',
    send: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    status: jest.fn(),
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => { handlers[event] = handler })
  }
  let Constructor: ((this: unknown, config: Record<string, unknown>) => void) | null = null
  const RED = {
    nodes: {
      createNode: jest.fn(),
      registerType: jest.fn((_type: string, ctor: typeof Constructor) => { Constructor = ctor })
    }
  }
  registerNode(RED as never)
  Constructor!.call(node, { id: 'sim-node', controlType: 'auto', ...config })
  const status = node.status as jest.Mock
  const close = () => new Promise<void>(resolve => handlers.close(resolve))
  return { node, handlers, status, close }
}

async function waitFor (condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor: timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function freePort (): Promise<number> {
  const probe = new S2CemSimulator({ port: 0 })
  const port = await probe.start()
  await probe.stop()
  return port
}

describe('s2-cem-sim node', () => {
  it('listens on its port, logs S2 messages on its output and stops on close', async () => {
    const port = await freePort()
    const { node, status, close } = setupNode({ port })
    await waitFor(() => status.mock.calls.length > 0)
    expect(status).toHaveBeenLastCalledWith({ fill: 'green', shape: 'ring', text: `port ${port}: 0 connected` })

    const transport = new S2WebSocketTransport({ url: `ws://127.0.0.1:${port}/`, reconnectInterval: 50 })
    await new Promise<void>(resolve => { transport.once('open', resolve); transport.connect() })
    const handshake = makeHandshake('rm')
    transport.send(JSON.stringify(handshake))

    await waitFor(() => (node.send as jest.Mock).mock.calls.length === 4)
    expect(status).toHaveBeenLastCalledWith({ fill: 'green', shape: 'dot', text: `port ${port}: 1 connected` })
    expect((node.send as jest.Mock).mock.calls.map(([msg]) => [msg.topic, msg.direction])).toEqual([
      ['Handshake', 'received'], ['ReceptionStatus', 'sent'], ['Handshake', 'sent'], ['HandshakeResponse', 'sent']
    ])
    expect((node.send as jest.Mock).mock.calls[0][0]).toEqual({ topic: 'Handshake', payload: handshake, direction: 'received', resourceId: undefined })

    const closed = new Promise<void>(resolve => transport.once('close', resolve))
    await close()
    await closed
    transport.disconnect()
    expect(status).toHaveBeenLastCalledWith({})
  })

  it('passes an input it can not carry out to done as an error', async () => {
    const { handlers, close } = setupNode({ port: 0 })
    const done = jest.fn()

    handlers.input({ topic: 'Instruction', payload: { operationModeId: 'mode-1' } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith(new Error('No resource manager is connected'))
    await close()
  })

  it.each([['empty', ''], ['left out', undefined]])('listens on a free port, and shows it, when the port is %s', async (_case, port) => {
    const { status, close } = setupNode({ port })
    await waitFor(() => status.mock.calls.length > 0)
    expect(status.mock.calls[0][0].text).toMatch(/^port [1-9][0-9]*: 0 connected$/)
    await close()
  })

  it.each([
    ['left out', undefined, undefined],
    ['empty', '', undefined],
    ['0', '0', 'Speed must be a number above 0, got 0'],
    ['not a number', 'fast', 'Speed must be a number above 0, got NaN']
  ])('replays a PriceProfile in real time when Speed is %s, and refuses one for a value it cannot use', async (_case, speed, error) => {
    const { handlers, close } = setupNode({ port: 0, speed })
    const done = jest.fn()
    handlers.input({ topic: 'PriceProfile', payload: { prices: [{ start: 0, price: 1 }] } }, jest.fn(), done)
    expect(done).toHaveBeenCalledWith(...(error ? [expect.objectContaining({ message: error })] : []))
    await close()
  })

  it('shows a red status when its port is in use', async () => {
    const other = new S2CemSimulator({ port: 0 })
    const port = await other.start()
    const { node, status, close } = setupNode({ port })

    await waitFor(() => status.mock.calls.length > 0)
    expect(status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: `port ${port} unavailable` })
    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('EADDRINUSE'))
    await close()
    await other.stop()
  })
})
