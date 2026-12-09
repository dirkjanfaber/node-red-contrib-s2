/**
 * Integration tests for S2WebSocketTransport reconnection behaviour.
 *
 * These tests use the CEM simulator on localhost so the full network path
 * (TCP connect, ping/pong, close) is exercised without any mocking.
 *
 * A short reconnectInterval (50 ms) keeps the suite fast while still
 * testing real async timing.
 */

import { AddressInfo } from 'net'
import { WebSocketServer } from 'ws'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'
import { S2CemSimulator } from '../../src/lib/s2/cem-simulator'
import { makeHandshake } from '../../src/lib/s2/messages'

const RECONNECT_MS = 50
const WAIT_MS = RECONNECT_MS * 6   // enough time for several reconnect cycles

jest.setTimeout(10_000)

let port: number

function makeTransport (port: number): S2WebSocketTransport {
  return new S2WebSocketTransport({
    url: `ws://127.0.0.1:${port}`,
    reconnectInterval: RECONNECT_MS,
    maxReconnectInterval: RECONNECT_MS * 4
  })
}

async function startCem (atPort = 0): Promise<S2CemSimulator> {
  const sim = new S2CemSimulator({ port: atPort })
  port = await sim.start()
  return sim
}

function wait (ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('S2WebSocketTransport - integration (real server)', () => {
  let cem: S2CemSimulator
  let transport: S2WebSocketTransport

  afterEach(async () => {
    transport.disconnect()
    await cem?.stop()
  })

  it('connects to a running server', async () => {
    cem = await startCem()
    transport = makeTransport(port)

    const opened = new Promise<void>(resolve => transport.once('open', resolve))
    transport.connect()
    await opened
  })

  it('reconnects after the server drops the connection and keeps listening', async () => {
    // The simulator can't drop a connection and keep listening, so this one uses a bare server
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => wss.once('listening', resolve))
    transport = makeTransport((wss.address() as AddressInfo).port)
    try {
      let openCount = 0
      transport.on('open', () => { openCount++ })

      const firstOpen = new Promise<void>(resolve => transport.once('open', resolve))
      transport.connect()
      await firstOpen

      wss.clients.forEach(c => c.terminate())

      await wait(WAIT_MS)
      expect(openCount).toBeGreaterThanOrEqual(2)
    } finally {
      transport.disconnect()
      wss.clients.forEach(c => c.terminate())
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  })

  it('retries until the server becomes available', async () => {
    // Use a fixed port that has nothing listening yet
    const probe = new S2CemSimulator({ port: 0 })
    port = await probe.start()
    await probe.stop()
    transport = makeTransport(port)

    const errors: Error[] = []
    transport.on('error', (e: Error) => errors.push(e))

    let openCount = 0
    transport.on('open', () => { openCount++ })

    transport.connect()

    // No server yet - should produce connection errors and keep retrying
    await wait(WAIT_MS)
    expect(errors.length).toBeGreaterThan(0)
    expect(openCount).toBe(0)

    // Now start the server on the same port
    cem = await startCem(port)

    const connected = new Promise<void>(resolve => transport.once('open', resolve))
    await connected
    expect(openCount).toBe(1)
  })

  it('reconnects multiple times after repeated server restarts', async () => {
    cem = await startCem()
    transport = makeTransport(port)

    let openCount = 0
    transport.on('open', () => { openCount++ })

    const firstOpen = new Promise<void>(resolve => transport.once('open', resolve))
    transport.connect()
    await firstOpen
    expect(openCount).toBe(1)

    // Cycle the server twice
    for (let i = 0; i < 2; i++) {
      await cem.stop()
      await cem.start()

      const reopen = new Promise<void>(resolve => transport.once('open', resolve))
      await reopen
    }

    expect(openCount).toBe(3)
  })

  it('does not reconnect after intentional disconnect()', async () => {
    cem = await startCem()
    transport = makeTransport(port)

    const firstOpen = new Promise<void>(resolve => transport.once('open', resolve))
    transport.connect()
    await firstOpen

    let openAfterDisconnect = 0
    transport.on('open', () => { openAfterDisconnect++ })

    transport.disconnect()

    await wait(WAIT_MS)
    expect(openAfterDisconnect).toBe(0)
  })

  it('emits activity on open and on message', async () => {
    cem = await startCem()
    transport = makeTransport(port)

    const activities: Date[] = []
    transport.on('activity', (d: Date) => activities.push(d))

    const firstOpen = new Promise<void>(resolve => transport.once('open', resolve))
    transport.connect()
    await firstOpen

    expect(activities).toHaveLength(1) // open
    expect(activities[0]).toBeInstanceOf(Date)

    // The CEM answers a Handshake
    let messages = 0
    transport.on('message', () => { messages++ })
    const msgReceived = new Promise<void>(resolve => transport.once('message', () => resolve()))
    transport.send(JSON.stringify(makeHandshake('rm')))
    await msgReceived

    expect(activities).toHaveLength(1 + messages) // open + each message
  })
})
