import { EventEmitter } from 'events'
import { readFileSync } from 'fs'
import { join } from 'path'
import { runInNewContext } from 'vm'
import { MessageType, serialize } from '../../src/lib/s2/messages'
import registerNode from '../../src/nodes/s2-resource/index'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'
import { S2DbusTransport } from '../../src/lib/transport/dbus'
import { claimResourceId } from '../../src/lib/s2/resource-id-registry'

// --- Transport mock (same pattern as test/nodes/s2-websocket.test.ts) ---

let mockTransport: EventEmitter & { connect: jest.Mock, disconnect: jest.Mock, send: jest.Mock }
let capturedTransportOptions: Record<string, unknown>

jest.mock('../../src/lib/transport/websocket', () => ({
  S2WebSocketTransport: jest.fn().mockImplementation((opts: Record<string, unknown>) => {
    capturedTransportOptions = opts
    return mockTransport
  })
}))

const mockSessions = { resolveConnection: jest.fn(), connectWhenPaired: jest.fn(), stop: jest.fn() }
let capturedSessionArgs: unknown[]

jest.mock('../../src/lib/s2-connect/node-red', () => {
  const S2ConnectSessions = jest.fn().mockImplementation((...args: unknown[]) => {
    capturedSessionArgs = args
    const pairingUrl = args[2] as string
    return { ...mockSessions, pairingUrl, transportOptions: (reconnectInterval: number) => ({ url: pairingUrl, reconnectInterval, resolveConnection: mockSessions.resolveConnection }) }
  })
  // As the real one: sessions only for a CEM config that uses S2 Connect
  const s2ConnectFor = (RED: unknown, cem: { connection?: string, pairingUrl: string }, resourceId: string) =>
    cem.connection === 's2connect' ? new S2ConnectSessions(RED, resourceId, cem.pairingUrl) : undefined
  return { S2ConnectSessions, s2ConnectFor }
})

let mockDbusTransport: EventEmitter & { connect: jest.Mock, disconnect: jest.Mock, send: jest.Mock, setActive: jest.Mock, setMeasurementValues: jest.Mock }
let capturedDbusTransportOptions: Record<string, unknown>

jest.mock('../../src/lib/transport/dbus', () => ({
  S2DbusTransport: jest.fn().mockImplementation((opts: Record<string, unknown>) => {
    capturedDbusTransportOptions = opts
    return mockDbusTransport
  })
}))

beforeEach(() => {
  const emitter = new EventEmitter() as EventEmitter & { connect: jest.Mock, disconnect: jest.Mock, send: jest.Mock }
  emitter.connect = jest.fn()
  emitter.disconnect = jest.fn()
  emitter.send = jest.fn()
  mockTransport = emitter
  capturedTransportOptions = {}

  const dbusEmitter = new EventEmitter() as EventEmitter & { connect: jest.Mock, disconnect: jest.Mock, send: jest.Mock, setActive: jest.Mock, setMeasurementValues: jest.Mock }
  dbusEmitter.connect = jest.fn()
  dbusEmitter.disconnect = jest.fn()
  dbusEmitter.send = jest.fn()
  dbusEmitter.setActive = jest.fn()
  dbusEmitter.setMeasurementValues = jest.fn()
  mockDbusTransport = dbusEmitter
  capturedDbusTransportOptions = {}
})

// --- Test helpers ---

const DEFAULT_CEM_CONFIG = {
  url: 'wss://cem.example.com/s2/ws/',
  credentials: {}
}

const DEFAULT_DBUS_CONFIG = {
  connectionMode: 'system',
  deviceType: 'acload',
  measurementType: '3_PHASE_SYMMETRIC',
  nrOfPhases: 1,
  position: 0,
  phaseSetting: 1,
  autoCalculateEnergy: true
}

function setupNode (config: Record<string, unknown>, cemConfig: unknown = DEFAULT_CEM_CONFIG, dbusConfig: unknown = DEFAULT_DBUS_CONFIG, nodeContext: Record<string, unknown> = {}) {
  // A resource ID per node id: the runtime refuses two running nodes with the same one.
  const merged: Record<string, unknown> = { id: 'node-test-id', cem: 'cem-cfg-id', dbusConfig: 'dbus-cfg-id', resourceId: `rid-for-${String(config.id ?? 'node-test-id')}`, ...config }

  const handlers: Record<string, (...args: unknown[]) => void> = {}
  const flowContext: Record<string, unknown> = {}
  const node: Record<string, unknown> = {
    id: merged.id,
    name: '',
    send: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    log: jest.fn(),
    debug: jest.fn(),
    status: jest.fn(),
    on: jest.fn((event: string, handler: (...args: unknown[]) => void) => { handlers[event] = handler }),
    context: jest.fn(() => ({
      get: jest.fn((key: string) => nodeContext[key]),
      set: jest.fn((key: string, value: unknown) => { nodeContext[key] = value }),
      flow: {
        get: jest.fn((key: string) => flowContext[key]),
        set: jest.fn((key: string, value: unknown) => { flowContext[key] = value })
      },
      global: { get: jest.fn(), set: jest.fn() }
    }))
  }

  const RED = {
    nodes: {
      createNode: jest.fn((n: Record<string, unknown>) => { Object.assign(n, node) }),
      registerType: jest.fn(),
      getNode: jest.fn((id: string) => {
        if (id === merged.cem) return cemConfig
        if (id === merged.dbusConfig) return dbusConfig
        return null
      })
    },
    comms: { publish: jest.fn() }
  }

  let Constructor: ((this: Record<string, unknown>, config: Record<string, unknown>) => void) | null = null
  RED.nodes.registerType.mockImplementation((_type: string, ctor: (this: Record<string, unknown>, config: Record<string, unknown>) => void) => {
    Constructor = ctor
  })

  registerNode(RED as never)
  Constructor!.call(node, merged as never)

  return { node, RED, handlers, nodeContext, flowContext }
}

const OMBC_SYSTEM_DESCRIPTION = JSON.stringify({
  operationModes: [{ id: 'mode-standby', diagnostic_label: 'Standby', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }], abnormal_condition_only: false }],
  transitions: [],
  timers: []
})

function outputAt (node: Record<string, unknown>, index: number): unknown[] {
  return (node.send as jest.Mock).mock.calls
    .map((c: unknown[]) => c[0] as unknown[])
    .filter((args) => Array.isArray(args) && args.length > index && args[index] !== null)
    .map((args) => args[index])
}

// --- RM identity (task 3.1) ---

describe('s2-resource - RM identity', () => {
  it('refuses to start without a resource ID instead of generating a new one on every start', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', resourceId: '' })

    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'resource ID missing' })
    expect(handlers.input).toBeUndefined()
  })

  it('parses comma-separated roles into role objects', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', roles: 'ENERGY_CONSUMER,ENERGY_PRODUCER' })
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )

    const rmd = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.RESOURCE_MANAGER_DETAILS
    }) as { payload: { message: { roles: Array<{ role: string }> } } } | undefined

    expect(rmd).toBeDefined()
    expect(rmd!.payload.message.roles.map((r) => r.role)).toEqual(['ENERGY_CONSUMER', 'ENERGY_PRODUCER'])
  })

  it('defaults manufacturer to "Custom (Node-RED)" and leaves model/firmwareVersion blank when not configured', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none' })
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )

    const rmd = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.RESOURCE_MANAGER_DETAILS
    }) as { payload: { message: Record<string, unknown> } } | undefined

    expect(rmd).toBeDefined()
    expect(rmd!.payload.message.manufacturer).toBe('Custom (Node-RED)')
    expect(rmd!.payload.message.model).toBe('')
    expect(rmd!.payload.message.firmware_version).toBe('')
  })
})

// --- NOT_CONTROLABLE opt-out via the "Not Ctrl" checkbox (control-type-availability-opt-in change) ---

describe('s2-resource - NOT_CONTROLABLE opt-out', () => {
  function connectAndHandshake (handlers: Record<string, (...args: unknown[]) => void>): void {
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )
  }

  function findRmd (node: Record<string, unknown>): { available_control_types: string[] } | undefined {
    const found = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.RESOURCE_MANAGER_DETAILS
    }) as { payload: { message: { available_control_types: string[] } } } | undefined
    return found?.payload.message
  }

  it('Control type: OMBC, checkbox checked (default), advertises OPERATION_MODE_BASED_CONTROL and NOT_CONTROLABLE', () => {
    // Editor's oneditsave unions the checkbox into 'OPERATION_MODE_BASED_CONTROL' when Control type: OMBC is selected.
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', controlTypes: 'NOT_CONTROLABLE,OPERATION_MODE_BASED_CONTROL', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndHandshake(handlers)

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['NOT_CONTROLABLE', 'OPERATION_MODE_BASED_CONTROL'])
  })

  it('Control type: OMBC, checkbox unchecked, omits NOT_CONTROLABLE', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', controlTypes: 'OPERATION_MODE_BASED_CONTROL', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndHandshake(handlers)

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['OPERATION_MODE_BASED_CONTROL'])
  })

  it('Control type: None, checkbox checked, advertises the manual selection plus NOT_CONTROLABLE', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', controlTypes: 'NOT_CONTROLABLE,POWER_ENVELOPE_BASED_CONTROL' })
    connectAndHandshake(handlers)

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['NOT_CONTROLABLE', 'POWER_ENVELOPE_BASED_CONTROL'])
  })

  it('Control type: None, checkbox unchecked, omits NOT_CONTROLABLE', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', controlTypes: 'POWER_ENVELOPE_BASED_CONTROL' })
    connectAndHandshake(handlers)

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['POWER_ENVELOPE_BASED_CONTROL'])
  })

  it('a SetAvailableControlTypes command omitting NOT_CONTROLABLE no longer results in it being advertised', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', controlTypes: 'NOT_CONTROLABLE,POWER_ENVELOPE_BASED_CONTROL' })
    connectAndHandshake(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: ['FILL_RATE_BASED_CONTROL'] } }, jest.fn(), jest.fn())

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['FILL_RATE_BASED_CONTROL'])
  })

  it('a SetAvailableControlTypes isControllable: false command advertises exactly NOT_CONTROLABLE', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none', controlTypes: 'NOT_CONTROLABLE,POWER_ENVELOPE_BASED_CONTROL' })
    connectAndHandshake(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ payload: { command: 'SetAvailableControlTypes', isControllable: false } }, jest.fn(), jest.fn())

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['NOT_CONTROLABLE'])
  })

  it('accepts SetAvailableControlTypes as a topic convenience command', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', controlTypes: 'NOT_CONTROLABLE,OPERATION_MODE_BASED_CONTROL', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndHandshake(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ topic: 'SetAvailableControlTypes', payload: { isControllable: false } }, jest.fn(), jest.fn())

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['NOT_CONTROLABLE'])
  })

  it('accepts ControlTypes as the topic convenience command', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', controlTypes: 'NOT_CONTROLABLE,OPERATION_MODE_BASED_CONTROL', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndHandshake(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ topic: 'ControlTypes', payload: { isControllable: false } }, jest.fn(), jest.fn())

    const rmd = findRmd(node)
    expect(rmd?.available_control_types).toEqual(['NOT_CONTROLABLE'])
  })
})

// --- Transport (task 3.2) ---

describe('s2-resource - Transport: WebSocket', () => {
  it('constructs the WebSocket transport from the referenced s2-cem-config, substituting resourceId', () => {
    setupNode({ transport: 'websocket', controlType: 'none', resourceId: 'my-resource-id' })

    expect(capturedTransportOptions.url).toBe('wss://cem.example.com/s2/ws/my-resource-id')
  })

  it('shows an error status and does not construct a transport when the CEM config is missing', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none', cem: 'missing-cem' }, null)

    expect(node.status as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ fill: 'red', text: 'CEM config missing' }))
  })

  it('sends Connect into the RM when the transport opens', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none' })

    mockTransport.emit('open')

    const rmDown = outputAt(node, 0)
    const connected = rmDown.find((m) => (m as { topic?: string }).topic === 'Connected')
    expect(connected).toBeDefined()
  })

  it('shows the configured CEM URL (not the internal "cem" session id) in status once connected', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none' })
    mockTransport.emit('open')

    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(node.status as jest.Mock).toHaveBeenCalledWith({ fill: 'green', shape: 'dot', text: `CEM connected (${DEFAULT_CEM_CONFIG.url}) - OMBC` })
  })

  it('shows the configured CEM config Name (over the URL) in status once connected, when set', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none' }, { ...DEFAULT_CEM_CONFIG, name: 'My CEM' })
    mockTransport.emit('open')

    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(node.status as jest.Mock).toHaveBeenCalledWith({ fill: 'green', shape: 'dot', text: 'CEM connected (My CEM) - OMBC' })
  })

  it('forwards an outbound s2Signal Message to the WebSocket transport instead of an output port', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none' })
    mockTransport.emit('open')

    // Trigger a message the RM sends outbound (ResourceManagerDetails, via HandshakeResponse)
    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(mockTransport.send).toHaveBeenCalled()
    // Only one output exists (downstream) when Transport: WebSocket - nothing sent with a
    // non-null first array element beyond that single output slot.
    expect((node.send as jest.Mock).mock.calls.every((c: unknown[]) => (c[0] as unknown[]).length === 1)).toBe(true)
  })

  it('publishes a Connect entry to the debug sidebar when the transport opens', () => {
    const { RED } = setupNode({ transport: 'websocket', controlType: 'none', debug: true })

    mockTransport.emit('open')

    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '<- from CEM cem (Connect)', msg: { cemId: 'cem' } }),
      false
    )
  })

  it('publishes inbound and outbound messages to the debug sidebar when debug is enabled', () => {
    const { RED } = setupNode({ transport: 'websocket', controlType: 'none', debug: true })
    mockTransport.emit('open')

    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '<- from CEM cem' }),
      false
    )
    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '-> to CEM cem' }),
      false
    )
  })

  it('does not publish to the debug sidebar when debug is disabled', () => {
    const { RED } = setupNode({ transport: 'websocket', controlType: 'none', debug: false })
    mockTransport.emit('open')

    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(RED.comms.publish as jest.Mock).not.toHaveBeenCalled()
  })

  it('shows grey "waiting for CEM" (not a stale green) while genuinely disconnected and reconnecting', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none' })
    mockTransport.emit('open')
    ;(node.status as jest.Mock).mockClear()

    mockTransport.emit('close')

    const statusCalls = (node.status as jest.Mock).mock.calls
    const lastStatus = statusCalls[statusCalls.length - 1][0]
    expect(lastStatus).toEqual({ fill: 'grey', shape: 'ring', text: 'waiting for CEM - OMBC' })
  })
})

describe('s2-resource - Transport: WebSocket with S2 Connect', () => {
  const S2_CONNECT_CEM = { connection: 's2connect', pairingUrl: 'https://cem.local/pairing/', url: '', credentials: {} }

  it('connects once paired, and sends ResourceManagerDetails without a Handshake', () => {
    const { node } = setupNode({ transport: 'websocket', controlType: 'none', resourceId: '1b4e28ba-2fa1-11d2-883f-0016d3cca427' }, S2_CONNECT_CEM)
    expect(capturedSessionArgs.slice(1)).toEqual(['1b4e28ba-2fa1-11d2-883f-0016d3cca427', 'https://cem.local/pairing/'])
    expect(capturedTransportOptions.resolveConnection).toBe(mockSessions.resolveConnection)
    expect(mockSessions.connectWhenPaired).toHaveBeenCalledWith(mockTransport, expect.any(Function))
    expect(mockTransport.connect).not.toHaveBeenCalled()

    mockTransport.emit('open')

    const sent = mockTransport.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string).message_type)
    expect(sent).toEqual([MessageType.RESOURCE_MANAGER_DETAILS])
    expect(node.status as jest.Mock).toHaveBeenCalledWith({ fill: 'green', shape: 'dot', text: 'CEM connected (https://cem.local/pairing/) - OMBC' })
  })
})

describe('s2-resource - Transport: External', () => {
  it('emits outbound RM messages on the "to transport" output (port 0) instead of using a WebSocket', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none' })

    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )

    const toTransport = outputAt(node, 0)
    expect(toTransport.length).toBeGreaterThan(0)
    expect(mockTransport.send).not.toHaveBeenCalled()
  })
})

describe('s2-resource - Transport: D-Bus', () => {
  it('constructs S2DbusTransport from the referenced s2-dbus-config and this node\'s own id', () => {
    setupNode({ transport: 'dbus', controlType: 'none', id: 'my-node-id' })

    expect(capturedDbusTransportOptions).toMatchObject({
      connectionMode: 'system',
      deviceType: 'acload',
      nodeId: 'my-node-id',
      nrOfPhases: 1,
      position: 0,
      phaseSetting: 1
    })
  })

  it('defaults to Transport: D-Bus when transport is not configured', () => {
    setupNode({ controlType: 'none' })

    expect(capturedDbusTransportOptions).toMatchObject({ deviceType: 'acload' })
  })

  it('uses the node\'s own Name for D-Bus CustomName, falling back to rmName', () => {
    setupNode({ transport: 'dbus', controlType: 'none', name: 'My Device', rmName: 'RM: My Device' })
    expect(capturedDbusTransportOptions.customName).toBe('My Device')

    setupNode({ transport: 'dbus', controlType: 'none', name: '', rmName: 'RM: My Device' })
    expect(capturedDbusTransportOptions.customName).toBe('RM: My Device')
  })

  it('shows an error status and does not connect when the D-Bus config is missing', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, null)

    expect(node.status as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ fill: 'red', text: 'D-Bus config missing' }))
    expect(mockDbusTransport.connect).not.toHaveBeenCalled()
  })

  it('shows an error status and does not connect for an unrecognized deviceType', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, { ...DEFAULT_DBUS_CONFIG, deviceType: 'nonsense' })

    expect(node.error as jest.Mock).toHaveBeenCalled()
    expect(node.status as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ fill: 'red', text: 'invalid deviceType: nonsense' }))
    expect(mockDbusTransport.connect).not.toHaveBeenCalled()
  })

  it('sends Connect into the RM when the D-Bus transport reports a CEM connected', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' })

    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)

    const downstream = outputAt(node, 0)
    const connected = downstream.find((m) => (m as { topic?: string }).topic === 'Connected')
    expect(connected).toBeDefined()
  })

  it('shows the real D-Bus-reported cemId (not the internal "cem" session id) in status once connected', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)

    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(node.status as jest.Mock).toHaveBeenCalledWith({ fill: 'green', shape: 'dot', text: 'CEM connected (dbus-cem-1) - OMBC' })
  })

  it('forwards an outbound s2Signal Message to the D-Bus transport instead of an output port', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)

    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(mockDbusTransport.send).toHaveBeenCalled()
    expect((node.send as jest.Mock).mock.calls.every((c: unknown[]) => (c[0] as unknown[]).length === 1)).toBe(true)
  })

  it('publishes inbound and outbound messages to the debug sidebar when debug is enabled', () => {
    const { RED } = setupNode({ transport: 'dbus', controlType: 'none', debug: true })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)

    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '<- from CEM dbus-cem-1' }),
      false
    )
    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '-> to CEM dbus-cem-1' }),
      false
    )
  })

  it('sets S2/0/Active via the D-Bus transport on SelectControlType', () => {
    setupNode({ transport: 'dbus', controlType: 'none' })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }))

    expect(mockDbusTransport.setActive).toHaveBeenCalledWith(1)
  })

  it('sends Disconnect into the RM when the D-Bus transport reports a CEM disconnected', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    ;(node.send as jest.Mock).mockClear()

    mockDbusTransport.emit('disconnect', 'dbus-cem-1')

    const downstream = outputAt(node, 0)
    const disconnected = downstream.find((m) => (m as { topic?: string }).topic === 'Disconnected')
    expect(disconnected).toBeDefined()
  })

  it('publishes a Disconnect entry to the debug sidebar with the real D-Bus cemId', () => {
    const { RED } = setupNode({ transport: 'dbus', controlType: 'none', debug: true })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    ;(RED.comms.publish as jest.Mock).mockClear()

    mockDbusTransport.emit('disconnect', 'dbus-cem-1')

    expect(RED.comms.publish as jest.Mock).toHaveBeenCalledWith(
      'debug',
      expect.objectContaining({ topic: '<- from CEM dbus-cem-1 (Disconnect)', msg: { cemId: 'dbus-cem-1' } }),
      false
    )
  })

  it('stays green "waiting for CEM" (not the RM\'s generic grey) after a CEM disconnects, since the D-Bus service is still registered', () => {
    const { node } = setupNode({ transport: 'dbus', controlType: 'none' })
    mockDbusTransport.emit('open')
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    ;(node.status as jest.Mock).mockClear()

    mockDbusTransport.emit('disconnect', 'dbus-cem-1')

    const statusCalls = (node.status as jest.Mock).mock.calls
    const lastStatus = statusCalls[statusCalls.length - 1][0]
    expect(lastStatus).toEqual({ fill: 'green', shape: 'ring', text: 'waiting for CEM - OMBC' })
  })
})

describe('s2-resource - power measurement advertised capability follows the active transport', () => {
  // For built-in transports (WebSocket/D-Bus), ResourceManagerDetails goes to the transport's
  // own send(), not a node output port - unlike Transport: External, where it's on node.send().
  function findResourceManagerDetailsSentVia (mockSend: jest.Mock): { provides_power_measurement_types: string[] } | undefined {
    const raw = mockSend.mock.calls.map((c: unknown[]) => c[0] as string).find((r) => r.includes(MessageType.RESOURCE_MANAGER_DETAILS))
    if (!raw) return undefined
    return JSON.parse(raw)
  }

  it('Transport: D-Bus advertises the D-Bus config\'s measurementType, ignoring the RM tab\'s own field', () => {
    setupNode(
      { transport: 'dbus', controlType: 'none', providesPowerMeasurement: '' },
      DEFAULT_CEM_CONFIG,
      { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 3 }
    )

    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    const rmd = findResourceManagerDetailsSentVia(mockDbusTransport.send as jest.Mock)
    expect(rmd?.provides_power_measurement_types).toEqual(['ELECTRIC.POWER.L1', 'ELECTRIC.POWER.L2', 'ELECTRIC.POWER.L3'])
  })

  it.each([1, 2, 3])('Transport: D-Bus advertises only wired phase L%s for a single-phase per-phase device', (phaseSetting) => {
    setupNode(
      { transport: 'dbus', controlType: 'none', providesPowerMeasurement: '' },
      DEFAULT_CEM_CONFIG,
      { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 1, phaseSetting }
    )

    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    const rmd = findResourceManagerDetailsSentVia(mockDbusTransport.send as jest.Mock)
    expect(rmd?.provides_power_measurement_types).toEqual([`ELECTRIC.POWER.L${phaseSetting}`])
  })

  it('Transport: WebSocket still uses the RM tab\'s own providesPowerMeasurement field', () => {
    setupNode({ transport: 'websocket', controlType: 'none', providesPowerMeasurement: '3_PHASE_SYMMETRIC' })

    mockTransport.emit('open')
    mockTransport.emit('message', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))

    const rmd = findResourceManagerDetailsSentVia(mockTransport.send as jest.Mock)
    expect(rmd?.provides_power_measurement_types).toEqual(['ELECTRIC.POWER.3_PHASE_SYMMETRIC'])
  })
})

describe('s2-resource - Transport: D-Bus power measurement relay', () => {
  function connectAndSelect (): void {
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }))
  }

  function findSentPowerMeasurement (): { values: Array<{ commodity_quantity: string, value: number }> } | undefined {
    const raw = (mockDbusTransport.send as jest.Mock).mock.calls
      .map((c: unknown[]) => c[0] as string)
      .find((r) => r.includes(MessageType.POWER_MEASUREMENT))
    return raw ? JSON.parse(raw) : undefined
  }

  it('relays a value cached before the CEM connects, once the RM starts power measurement', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none', providesPowerMeasurement: '3_PHASE_SYMMETRIC' })
    handlers.input({ payload: { 'Ac/Power': 1800 } }, jest.fn(), jest.fn())

    connectAndSelect()

    const sent = findSentPowerMeasurement()
    expect(sent).toBeDefined()
    expect(sent!.values).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1800 }])
  })

  it('relays an updated value fed to the input while active', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none', providesPowerMeasurement: '3_PHASE_SYMMETRIC' })
    connectAndSelect()
    ;(mockDbusTransport.send as jest.Mock).mockClear()

    handlers.input({ payload: { 'Ac/Power': 2200 } }, jest.fn(), jest.fn())

    const sent = findSentPowerMeasurement()
    expect(sent).toBeDefined()
    expect(sent!.values).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 2200 }])
  })

  it('does not relay a value fed to the input before the CEM has started measurement', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none' })

    handlers.input({ payload: { 'Ac/Power': 900 } }, jest.fn(), jest.fn())

    expect(findSentPowerMeasurement()).toBeUndefined()
  })

  it('updates the D-Bus cache from a native `command: PowerMeasurement` message, in addition to relaying it to the CEM as-is', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none', providesPowerMeasurement: '3_PHASE_SYMMETRIC' })
    connectAndSelect()
    ;(mockDbusTransport.send as jest.Mock).mockClear()

    handlers.input({
      payload: {
        command: 'PowerMeasurement',
        cemId: 'cem',
        values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }]
      }
    }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalledWith({
      'Ac/Power': 1500, 'Ac/L1/Power': 500, 'Ac/L2/Power': 500, 'Ac/L3/Power': 500
    })
    const sent = findSentPowerMeasurement()
    expect(sent).toBeDefined()
    expect(sent!.values).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }])
  })

  it('updates the D-Bus BusItem property even before the CEM has started measurement (and splits evenly across per-phase properties, per 3-phase-symmetric)', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none' })

    handlers.input({ payload: { 'Ac/Power': 900 } }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalledWith({ 'Ac/Power': 900, 'Ac/L1/Power': 300, 'Ac/L2/Power': 300, 'Ac/L3/Power': 300 })
  })

  it('passes measurementType through to S2DbusTransport', () => {
    setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3' })

    expect(capturedDbusTransportOptions.measurementType).toBe('L1_L2_L3')
  })

  it('passes autoCalculateEnergy through to S2DbusTransport', () => {
    setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, { ...DEFAULT_DBUS_CONFIG, autoCalculateEnergy: false })

    expect(capturedDbusTransportOptions.autoCalculateEnergy).toBe(false)
  })

  it('maps a scalar `values` input to the wired phase, proving nrOfPhases/phaseSetting reach PowerMeasurementCache', () => {
    const { handlers } = setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 1, phaseSetting: 2 })

    handlers.input({ payload: { values: 10 } }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalledWith({ 'Ac/L2/Power': 10, 'Ac/Power': 10 })
  })

  it('selects the wired phase from a three-element `values` array on a single-phase device', () => {
    const { node, handlers } = setupNode({ transport: 'dbus', controlType: 'none' }, DEFAULT_CEM_CONFIG, { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 1, phaseSetting: 2 })

    handlers.input({ payload: { values: [11, 22, 33] } }, jest.fn(), jest.fn())

    expect(node.warn as jest.Mock).toHaveBeenCalledWith(expect.stringContaining('wired phase'))
    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalledWith({ 'Ac/L2/Power': 22, 'Ac/Power': 22 })
  })
})

// --- Control type (task 4.1) ---

describe('s2-resource - Control type: OMBC', () => {
  function connectAndSelectOmbc (handlers: Record<string, (...args: unknown[]) => void>): void {
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) } },
      jest.fn(), jest.fn()
    )
  }

  it('sends OMBC.SystemDescription (built from config) to the CEM once OMBC is selected, without a downstream "from CEM" passthrough', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndSelectOmbc(handlers)

    const toTransport = outputAt(node, 0)
    const sysDesc = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_SYSTEM_DESCRIPTION
    }) as { payload: { message: { operation_modes: Array<{ id: string }> } } } | undefined

    expect(sysDesc).toBeDefined()
    expect(sysDesc!.payload.message.operation_modes[0].id).toBe('mode-standby')
  })

  it('sends OMBC.Status for the configured default mode once OMBC is selected, without a separate confirm', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, defaultOperationModeId: 'mode-standby' })
    connectAndSelectOmbc(handlers)

    const toTransport = outputAt(node, 0)
    const status = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined

    expect(status).toBeDefined()
    expect(status!.payload.message.active_operation_mode_id).toBe('mode-standby')
  })

  it('keeps the mode confirmed last over the configured default mode after a redeploy', () => {
    const sd = JSON.parse(OMBC_SYSTEM_DESCRIPTION)
    sd.operationModes.push({ ...sd.operationModes[0], id: 'mode-on', diagnostic_label: 'On' })
    const config = { transport: 'external', controlType: 'ombc', systemDescription: JSON.stringify(sd), defaultOperationModeId: 'mode-standby' }
    const { handlers, nodeContext } = setupNode(config)
    connectAndSelectOmbc(handlers)
    handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Disconnect', cemId: 'cem-1' } }, jest.fn(), jest.fn())

    const redeployed = setupNode(config, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    connectAndSelectOmbc(redeployed.handlers)

    const status = outputAt(redeployed.node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined
    expect(status!.payload.message.active_operation_mode_id).toBe('mode-on')
  })

  it('reports no deleted mode after a redeploy that kept the CEM\'s status', () => {
    const sd = JSON.parse(OMBC_SYSTEM_DESCRIPTION)
    const nodeContext = {}
    const withOn = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: JSON.stringify({ ...sd, operationModes: [...sd.operationModes, { ...sd.operationModes[0], id: 'mode-on' }] }) }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    connectAndSelectOmbc(withOn.handlers)
    withOn.handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())

    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    connectAndSelectOmbc(handlers)

    const status = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    })
    expect(status).toBeUndefined()
  })

  it('keeps the mode confirmed last on the first deploy after an upgrade', () => {
    const sd = JSON.parse(OMBC_SYSTEM_DESCRIPTION)
    const systemDescription = JSON.stringify({ ...sd, operationModes: [...sd.operationModes, { ...sd.operationModes[0], id: 'mode-on' }] })
    // A context kept by an earlier version: the mode confirmed last, and no record of the Default mode.
    const nodeContext = { s2OmbcDefaultStatus: { activeOperationModeId: 'mode-on', operationModeFactor: 1 } }

    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription, defaultOperationModeId: 'mode-standby' }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    connectAndSelectOmbc(handlers)

    const status = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined
    expect(status!.payload.message.active_operation_mode_id).toBe('mode-on')
  })

  it('confirms the default mode again after a redeploy that deleted the mode confirmed last', () => {
    const sd = JSON.parse(OMBC_SYSTEM_DESCRIPTION)
    const nodeContext = {}
    const withOn = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: JSON.stringify({ ...sd, operationModes: [...sd.operationModes, { ...sd.operationModes[0], id: 'mode-on' }] }), defaultOperationModeId: 'mode-standby' }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    withOn.handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-on' } }, jest.fn(), jest.fn())

    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, defaultOperationModeId: 'mode-standby' }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    connectAndSelectOmbc(handlers)

    const status = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined
    expect(status!.payload.message.active_operation_mode_id).toBe('mode-standby')
  })

  it.each([
    ['to another mode', ['mode-standby', 'mode-on'], 'mode-standby', 'mode-on'],
    ['to None and back', ['mode-standby', '', 'mode-standby'], 'mode-on', 'mode-standby']
  ])('confirms a default mode changed %s after a redeploy', (_, defaultModes, confirmed, expected) => {
    const sd = JSON.parse(OMBC_SYSTEM_DESCRIPTION)
    const systemDescription = JSON.stringify({ ...sd, operationModes: [...sd.operationModes, { ...sd.operationModes[0], id: 'mode-on' }] })
    const nodeContext = {}
    const deploy = (defaultOperationModeId: string) => setupNode({ transport: 'external', controlType: 'ombc', systemDescription, defaultOperationModeId }, DEFAULT_CEM_CONFIG, DEFAULT_DBUS_CONFIG, nodeContext)
    deploy(defaultModes[0]).handlers.input({ topic: 'ModeConfirmation', payload: { id: confirmed } }, jest.fn(), jest.fn())
    defaultModes.slice(1, -1).forEach(deploy)

    const { node, handlers } = deploy(defaultModes[defaultModes.length - 1])
    connectAndSelectOmbc(handlers)

    const status = outputAt(node, 0).find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined
    expect(status!.payload.message.active_operation_mode_id).toBe(expected)
  })

  it('reports an error instead of throwing when defaultOperationModeId does not match any configured mode', () => {
    const { node } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, defaultOperationModeId: 'nonexistent-mode' })

    expect(node.error as jest.Mock).toHaveBeenCalledWith(expect.stringContaining('default mode'))
  })

  it('resolves an OMBC instruction into a ModeInstruction on the downstream output', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({
      payload: {
        command: 'Message',
        cemId: 'cem-1',
        message: serialize({
          message_type: MessageType.OMBC_INSTRUCTION,
          message_id: 'msg-1',
          id: 'instr-1',
          execution_time: new Date(Date.now() - 1000).toISOString(),
          operation_mode_id: 'mode-standby',
          operation_mode_factor: 1,
          abnormal_condition: false
        })
      }
    }, jest.fn(), jest.fn())

    const downstream = outputAt(node, 1)
    const instr = downstream.find((m) => (m as { topic?: string }).topic === 'ModeInstruction')
    expect(instr).toBeDefined()
    expect((instr as { payload: { id: string } }).payload.id).toBe('mode-standby')
  })

  it('uses the configured wired phase shape for a single-phase ModeInstruction', () => {
    const systemDescription = JSON.stringify({
      operationModes: [{
        id: 'mode-phase', diagnostic_label: 'Phase mode', abnormal_condition_only: false,
        power_ranges: [
          { commodity_quantity: 'ELECTRIC.POWER.L1', start_of_range: 0, end_of_range: 300 },
          { commodity_quantity: 'ELECTRIC.POWER.L2', start_of_range: 0, end_of_range: 600 },
          { commodity_quantity: 'ELECTRIC.POWER.L3', start_of_range: 0, end_of_range: 900 }
        ]
      }],
      transitions: [], timers: []
    })
    const { node, handlers } = setupNode(
      { transport: 'dbus', controlType: 'ombc', systemDescription },
      DEFAULT_CEM_CONFIG,
      { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 1, phaseSetting: 2 }
    )
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({
      payload: {
        command: 'Message', cemId: 'cem-1',
        message: serialize({
          message_type: MessageType.OMBC_INSTRUCTION, message_id: 'msg-phase', id: 'instr-phase',
          execution_time: new Date(Date.now() - 1000).toISOString(), operation_mode_id: 'mode-phase',
          operation_mode_factor: 0.5, abnormal_condition: false
        })
      }
    }, jest.fn(), jest.fn())

    const instr = outputAt(node, 0).find((m) => (m as { topic?: string }).topic === 'ModeInstruction') as { payload: { commodityPower: unknown, values: unknown } }
    expect(instr.payload.commodityPower).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.L2', value: 300 }])
    expect(instr.payload.values).toEqual([300])
  })

  it('routes topic PowerMeasurement through built-in OMBC for S2 relay, and also updates the D-Bus cache', () => {
    const { node, handlers } = setupNode(
      { transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION },
      DEFAULT_CEM_CONFIG,
      { ...DEFAULT_DBUS_CONFIG, measurementType: '3_PHASE_SYMMETRIC', nrOfPhases: 3 }
    )
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({
      cemId: 'cem-1',
      topic: 'PowerMeasurement',
      payload: {
        commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1200 }]
      }
    }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalledWith({
      'Ac/Power': 1200, 'Ac/L1/Power': 400, 'Ac/L2/Power': 400, 'Ac/L3/Power': 400
    })
    const sends = (mockDbusTransport.send as jest.Mock).mock.calls.filter((call: unknown[]) => (
      typeof call[0] === 'string' && call[0].includes('PowerMeasurement')
    ))
    // Sent to the CEM exactly once - via OMBC, not duplicated by the D-Bus cache path.
    expect(sends).toHaveLength(1)
  })

  it('routes a complete ModeInstruction payload to OMBC confirmation before D-Bus measurement caching', () => {
    const { node, handlers } = setupNode(
      { transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION },
      DEFAULT_CEM_CONFIG,
      { ...DEFAULT_DBUS_CONFIG, measurementType: 'L1_L2_L3', nrOfPhases: 3 }
    )
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({
      cemId: 'cem-1',
      topic: 'ModeConfirmation',
      payload: {
        id: 'mode-standby',
        index: 0,
        label: 'Standby',
        factor: 1,
        commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 0 }],
        values: 0
      }
    }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).not.toHaveBeenCalled()
    const statusMessage = (mockDbusTransport.send as jest.Mock).mock.calls
      .map((call: unknown[]) => call[0])
      .find((raw) => typeof raw === 'string' && raw.includes('OMBC.Status'))
    expect(statusMessage).toBeDefined()
  })

  function sendOmbcInstruction (handlers: Record<string, (...args: unknown[]) => void>): void {
    handlers.input({
      payload: {
        command: 'Message',
        cemId: 'cem-1',
        message: serialize({
          message_type: MessageType.OMBC_INSTRUCTION,
          message_id: 'msg-1',
          id: 'instr-1',
          execution_time: new Date(Date.now() - 1000).toISOString(),
          operation_mode_id: 'mode-standby',
          operation_mode_factor: 1,
          abnormal_condition: false
        })
      }
    }, jest.fn(), jest.fn())
  }

  it('auto-confirms an instructed mode when autoConfirmInstructions is enabled, sending an updated OMBC.Status without a separate confirm', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, autoConfirmInstructions: true })
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    sendOmbcInstruction(handlers)

    const toTransport = outputAt(node, 0)
    const status = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    }) as { payload: { message: { active_operation_mode_id: string } } } | undefined

    expect(status).toBeDefined()
    expect(status!.payload.message.active_operation_mode_id).toBe('mode-standby')
  })

  it('does not auto-confirm an instructed mode by default', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    sendOmbcInstruction(handlers)

    const toTransport = outputAt(node, 0)
    const status = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    })

    expect(status).toBeUndefined()
  })

  it('routes a ModeConfirmation on the node input to the built-in OMBC controller', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    connectAndSelectOmbc(handlers)
    ;(node.send as jest.Mock).mockClear()

    handlers.input({ topic: 'ModeConfirmation', payload: { id: 'mode-standby' }, cemId: 'cem-1' }, jest.fn(), jest.fn())

    const toTransport = outputAt(node, 0)
    const status = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    })
    expect(status).toBeDefined()
  })
})

describe('s2-resource - Control type: FRBC', () => {
  const ACTUATOR = '5f0c3a62-8d1e-4b7a-9c35-2e6f1a7b8c90'
  const CHARGE = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed'
  const IDLE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

  // What the dialog's Friendly form saves for a 10 kWh battery, from the shipped editor script.
  function batterySystemDescription (): string {
    const window: Record<string, unknown> = {}
    runInNewContext(readFileSync(join(__dirname, '../../resources/s2-frbc-editor.js'), 'utf8'), { window })
    const editor = window.__s2FrbcEditor as { systemDescription: (form: unknown) => unknown }
    return JSON.stringify(editor.systemDescription({
      preset: 'battery',
      actuatorId: ACTUATOR,
      unit: '%',
      min: 0,
      max: 100,
      size: 10,
      cop: null,
      minOn: 0,
      minOff: 0,
      modes: [
        { id: CHARGE, label: 'Charge', from: 0, to: 3000 },
        { id: IDLE, label: 'Idle', from: 0, to: 0 },
        { id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', label: 'Discharge', from: -3000, to: 0 }
      ]
    }))
  }

  function setupFrbc (config: Record<string, unknown> = {}) {
    const result = setupNode({ transport: 'external', controlType: 'frbc', controlTypes: 'FILL_RATE_BASED_CONTROL', frbcSystemDescription: batterySystemDescription(), ...config })
    const { handlers, node } = result
    const fromCem = (message: Record<string, unknown>): void => {
      handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize(message) } }, jest.fn(), jest.fn())
    }
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    fromCem({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' })
    fromCem({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'FILL_RATE_BASED_CONTROL' })
    const instruct = (): void => fromCem({
      message_type: MessageType.FRBC_INSTRUCTION,
      message_id: 'msg-1',
      id: 'instr-1',
      actuator_id: ACTUATOR,
      operation_mode: CHARGE,
      operation_mode_factor: 0.5,
      execution_time: new Date(Date.now() - 1000).toISOString(),
      abnormal_condition: false
    })
    // S2 messages sent to the CEM, in order.
    const toCem = (): Array<Record<string, unknown>> => outputAt(node, 0)
      .map((m) => (m as { payload?: { message?: Record<string, unknown> } }).payload?.message)
      .filter((m): m is Record<string, unknown> => !!m)
    const toCemOfType = (type: string): Array<Record<string, unknown>> => toCem().filter(m => m.message_type === type)
    return { ...result, instruct, toCemOfType }
  }

  it('sends the configured FRBC.SystemDescription once the CEM selects FRBC, and tells the flow', () => {
    const { node, toCemOfType } = setupFrbc()

    const [sysDesc] = toCemOfType(MessageType.FRBC_SYSTEM_DESCRIPTION) as Array<{ actuators: Array<{ id: string }> }>
    expect(sysDesc.actuators[0].id).toBe(ACTUATOR)
    expect(outputAt(node, 1)).toEqual([{ topic: 'Selected', payload: { controlType: 'FILL_RATE_BASED_CONTROL' }, cemId: 'cem-1' }])
  })

  it('takes a bare number without a topic as the fill level', () => {
    const { handlers, toCemOfType } = setupFrbc()
    const done = jest.fn()

    handlers.input({ payload: 42 }, jest.fn(), done)
    handlers.input({ topic: '', payload: 43 }, jest.fn(), jest.fn())

    expect(done).toHaveBeenCalledWith()
    expect(toCemOfType(MessageType.FRBC_STORAGE_STATUS).map(m => m.present_fill_level)).toEqual([42, 43])
  })

  it('warns about a number that has a topic, instead of dropping it silently', () => {
    const { node, handlers, toCemOfType } = setupFrbc()
    const done = jest.fn()

    handlers.input({ topic: 'boiler/temperature', payload: 42 }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect(node.warn).toHaveBeenCalledWith(expect.stringContaining('Ignored number 42 with msg.topic "boiler/temperature"'))
    expect(toCemOfType(MessageType.FRBC_STORAGE_STATUS)).toEqual([])
  })

  it('takes topic StorageStatus with { fillLevel }, as s2-frbc does', () => {
    const { handlers, toCemOfType } = setupFrbc()

    handlers.input({ topic: 'StorageStatus', payload: { fillLevel: 55 } }, jest.fn(), jest.fn())

    expect(toCemOfType(MessageType.FRBC_STORAGE_STATUS).map(m => m.present_fill_level)).toEqual([55])
  })

  it('emits an ActuatorInstruction downstream and waits for the flow to confirm it', () => {
    const { node, handlers, instruct, toCemOfType } = setupFrbc()
    ;(node.send as jest.Mock).mockClear()

    instruct()

    const [instruction] = outputAt(node, 1) as Array<{ topic: string, payload: Record<string, unknown>, cemId: string }>
    expect(instruction.topic).toBe('ActuatorInstruction')
    expect(instruction.payload).toMatchObject({ instructionId: 'instr-1', actuatorId: ACTUATOR, operationModeId: CHARGE, operationModeLabel: 'Charge', factor: 0.5, values: 1500 })
    expect(toCemOfType(MessageType.FRBC_ACTUATOR_STATUS)).toEqual([])

    handlers.input({ topic: 'ActuatorConfirmation', payload: instruction.payload, cemId: 'cem-1' }, jest.fn(), jest.fn())

    expect(toCemOfType(MessageType.FRBC_ACTUATOR_STATUS)).toEqual([expect.objectContaining({ actuator_id: ACTUATOR, active_operation_mode_id: CHARGE, operation_mode_factor: 0.5 })])
    expect(toCemOfType(MessageType.INSTRUCTION_STATUS_UPDATE).map(m => m.status_type)).toContain('SUCCEEDED')
  })

  it('confirms the instruction itself with frbcAutoConfirmInstructions', () => {
    const { instruct, toCemOfType } = setupFrbc({ frbcAutoConfirmInstructions: true })

    instruct()

    expect(toCemOfType(MessageType.FRBC_ACTUATOR_STATUS)).toEqual([expect.objectContaining({ active_operation_mode_id: CHARGE })])
    expect(toCemOfType(MessageType.INSTRUCTION_STATUS_UPDATE).map(m => m.status_type)).toContain('SUCCEEDED')
  })

  it('does not take OMBC\'s autoConfirmInstructions for its own', () => {
    const { instruct, toCemOfType } = setupFrbc({ autoConfirmInstructions: true })

    instruct()

    expect(toCemOfType(MessageType.FRBC_ACTUATOR_STATUS)).toEqual([])
  })

  it('sends topic PowerMeasurement to the CEM, as built-in OMBC does', () => {
    const { node, handlers, toCemOfType } = setupFrbc()
    const done = jest.fn()

    handlers.input({ topic: 'PowerMeasurement', payload: { values: 1500 } }, jest.fn(), done)

    expect(done).toHaveBeenCalledWith()
    expect(node.warn).not.toHaveBeenCalled()
    expect(toCemOfType(MessageType.POWER_MEASUREMENT).map(m => m.values)).toEqual([[{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }]])
  })

  it('routes an ActuatorInstruction payload wired back as confirmation to FRBC, not to the D-Bus power measurement', () => {
    const { handlers } = setupFrbc({ transport: 'dbus' })

    handlers.input({
      topic: 'ActuatorConfirmation',
      payload: { actuatorId: ACTUATOR, operationModeId: IDLE, factor: 1, commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 0 }], values: 0 }
    }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).not.toHaveBeenCalled()
  })

  it('sends topic PowerMeasurement over D-Bus in the shapes built-in OMBC takes, and sets it on D-Bus', () => {
    const { node, handlers } = setupNode({ transport: 'dbus', controlType: 'frbc', controlTypes: 'FILL_RATE_BASED_CONTROL', frbcSystemDescription: batterySystemDescription() })
    mockDbusTransport.emit('connect', 'dbus-cem-1', 300)
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }))
    mockDbusTransport.emit('message', 'dbus-cem-1', serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'FILL_RATE_BASED_CONTROL' }))
    const done = jest.fn()

    handlers.input({ topic: 'PowerMeasurement', payload: { values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }] } }, jest.fn(), done)
    handlers.input({ topic: 'PowerMeasurement', payload: { values: 1200 } }, jest.fn(), jest.fn())

    expect(done).toHaveBeenCalledWith()
    expect(node.warn).not.toHaveBeenCalled()
    const sent = (mockDbusTransport.send as jest.Mock).mock.calls
      .map((call: unknown[]) => JSON.parse(call[0] as string) as { message_type: string, values?: unknown })
      .filter(m => m.message_type === MessageType.POWER_MEASUREMENT)
    expect(sent.map(m => m.values)).toEqual([1500, 1200].map(value => [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value }]))
    expect((mockDbusTransport.setMeasurementValues as jest.Mock).mock.calls.map((call: unknown[]) => (call[0] as Record<string, number>)['Ac/Power'])).toEqual([1500, 1200])
  })

  it('still caches a power reading for D-Bus', () => {
    const { handlers } = setupFrbc({ transport: 'dbus' })

    handlers.input({ payload: { values: 1500 } }, jest.fn(), jest.fn())

    expect(mockDbusTransport.setMeasurementValues).toHaveBeenCalled()
  })

  it.each([
    ['is missing, as on a node saved before FRBC was built in', undefined, 'not configured'],
    ['is not JSON', '{', 'invalid JSON'],
    ['is not a valid system description', '{"actuators":[],"storage":{}}', 'System description']
  ])('refuses to start when the system description %s', (_name, frbcSystemDescription, expected) => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'frbc', frbcSystemDescription })

    expect(node.error).toHaveBeenCalledWith(expect.stringContaining(expected))
    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'invalid FRBC config' })
    expect(handlers.input).toBeUndefined()
  })
})

describe('s2-resource - Control type: None', () => {
  it('forwards raw CEM messages on the downstream output, identical in shape to s2-rm\'s "from CEM" output', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none' })

    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )

    const downstream = outputAt(node, 1)
    const handshakeMsg = downstream.find((m) => (m as { payload?: { message_type?: string } }).payload?.message_type === MessageType.HANDSHAKE_RESPONSE)
    expect(handshakeMsg).toBeDefined()
    expect((handshakeMsg as { topic: string }).topic).toBe(MessageType.HANDSHAKE_RESPONSE)
  })

  it('routes a command-shaped input message (e.g. UpdateStatus from an external control-type node) to the RM', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none' })
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )
    ;(node.send as jest.Mock).mockClear()

    handlers.input({
      payload: { command: 'UpdateStatus', cemId: 'cem-1', controlType: 'OPERATION_MODE_BASED_CONTROL', ombc: { activeOperationModeId: 'mode-on', operationModeFactor: 1 } }
    }, jest.fn(), jest.fn())

    const toTransport = outputAt(node, 0)
    const status = toTransport.find((m) => {
      const payload = (m as { payload?: { message?: { message_type?: string } } }).payload
      return payload?.message?.message_type === MessageType.OMBC_STATUS
    })
    expect(status).toBeDefined()
  })
})

// --- Port contract (task 5.1) ---

describe('s2-resource - port contract parity with s2-rm (Transport: External, Control type: None)', () => {
  it('emits exactly two outputs - "to transport" at index 0, "from CEM" at index 1 - matching s2-rm exactly', () => {
    const { node, handlers } = setupNode({ transport: 'external', controlType: 'none' })

    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 30 } }, jest.fn(), jest.fn())

    const calls = (node.send as jest.Mock).mock.calls.map((c: unknown[]) => c[0] as unknown[])
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) {
      expect(args.length).toBe(2)
    }
    const connected = outputAt(node, 1).find((m) => (m as { topic?: string }).topic === 'Connected')
    expect(connected).toBeDefined()
  })
})

// --- Duplicate resource ID ---

describe('s2-resource - duplicate resource ID', () => {
  it('refuses to start when another running node holds the same resourceId', () => {
    setupNode({ id: 'first-node', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: 'rid-dup-dbus' })
    ;(S2DbusTransport as unknown as jest.Mock).mockClear()

    const { node, handlers } = setupNode({ id: 'second-node', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: 'rid-dup-dbus' })

    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('first-node'))
    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'duplicate resource ID' })
    expect(S2DbusTransport).not.toHaveBeenCalled()
    expect(handlers.input).toBeUndefined()
  })

  it('opens no WebSocket connection when refused', () => {
    setupNode({ id: 'first-node', transport: 'websocket', controlType: 'none', resourceId: 'rid-dup-ws' })
    ;(S2WebSocketTransport as unknown as jest.Mock).mockClear()

    setupNode({ id: 'second-node', transport: 'websocket', controlType: 'none', resourceId: 'rid-dup-ws' })

    expect(S2WebSocketTransport).not.toHaveBeenCalled()
  })

  it('starts normally once the node holding the resourceId has closed', () => {
    const first = setupNode({ id: 'first-node', transport: 'external', controlType: 'none', resourceId: 'rid-dup-release' })
    first.handlers.close(jest.fn())

    const { node, handlers } = setupNode({ id: 'second-node', transport: 'external', controlType: 'none', resourceId: 'rid-dup-release' })

    expect(node.error).not.toHaveBeenCalled()
    expect(handlers.input).toBeDefined()
  })

  it('starts normally when redeployed with the same node id', () => {
    setupNode({ id: 'same-node', transport: 'external', controlType: 'none', resourceId: 'rid-dup-redeploy' })

    const { node, handlers } = setupNode({ id: 'same-node', transport: 'external', controlType: 'none', resourceId: 'rid-dup-redeploy' })

    expect(node.error).not.toHaveBeenCalled()
    expect(handlers.input).toBeDefined()
  })
})

describe('s2-resource - transport claim and environment variables', () => {
  it('refuses to start when another transport already carries the resource ID (WebSocket)', () => {
    claimResourceId('rid-ws-transport-held', 'some-s2-websocket', 'transport')
    ;(S2WebSocketTransport as unknown as jest.Mock).mockClear()

    const { node, handlers } = setupNode({ id: 'ws-res', transport: 'websocket', controlType: 'none', resourceId: 'rid-ws-transport-held' })

    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('some-s2-websocket'))
    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'duplicate resource ID' })
    expect(S2WebSocketTransport).not.toHaveBeenCalled()
    expect(handlers.input).toBeUndefined()
  })

  it('refuses to start when another transport already carries the resource ID (D-Bus)', () => {
    claimResourceId('rid-dbus-transport-held', 'some-s2-websocket', 'transport')
    ;(S2DbusTransport as unknown as jest.Mock).mockClear()

    setupNode({ id: 'dbus-res', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: 'rid-dbus-transport-held' })

    expect(S2DbusTransport).not.toHaveBeenCalled()
  })

  it('leaves the transport claim free with Transport: External', () => {
    setupNode({ id: 'ext-res', transport: 'external', controlType: 'none', resourceId: 'rid-external-no-transport' })

    expect(claimResourceId('rid-external-no-transport', 'external-s2-websocket', 'transport')).toEqual({ claimed: true })
  })

  it('gives up its RM claim when its own transport claim is refused', () => {
    claimResourceId('rid-rm-claim-rollback', 'some-s2-websocket', 'transport')
    setupNode({ id: 'refused-res', transport: 'websocket', controlType: 'none', resourceId: 'rid-rm-claim-rollback' })

    expect(claimResourceId('rid-rm-claim-rollback', 'other-rm', 'rm')).toEqual({ claimed: true })
  })

  it('refuses to start when its resource ID is an environment variable that is not set', () => {
    ;(S2DbusTransport as unknown as jest.Mock).mockClear()

    const { node, handlers } = setupNode({ id: 'env-res', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: '${S2_RESOURCE_ID}' })

    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('S2_RESOURCE_ID'))
    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'resource ID variable not set' })
    expect(S2DbusTransport).not.toHaveBeenCalled()
    expect(handlers.input).toBeUndefined()
  })

  it('says to deploy the refused node again once the other node is gone', () => {
    setupNode({ id: 'holder', transport: 'external', controlType: 'none', resourceId: 'rid-guidance' })

    const { node } = setupNode({ id: 'refused', transport: 'external', controlType: 'none', resourceId: 'rid-guidance' })

    expect(node.error).toHaveBeenCalledWith(expect.stringMatching(/deploy/i))
  })

  it('releases its claims even when disconnecting the transport throws', () => {
    const first = setupNode({ id: 'throwing-res', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: 'rid-release-on-throw' })
    mockDbusTransport.disconnect.mockImplementation(() => { throw new Error('bus gone') })
    expect(() => first.handlers.close(jest.fn())).toThrow('bus gone')

    expect(claimResourceId('rid-release-on-throw', 'next-rm', 'rm')).toEqual({ claimed: true })
    expect(claimResourceId('rid-release-on-throw', 'next-transport', 'transport')).toEqual({ claimed: true })
  })
})

describe('s2-resource - resource ID start-up check', () => {
  it('refuses a resource ID outside the S2 ID format', () => {
    ;(S2DbusTransport as unknown as jest.Mock).mockClear()

    const { node, handlers } = setupNode({ id: 'invalid-res', transport: 'dbus', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, resourceId: 'boiler 1' })

    expect(node.error).toHaveBeenCalledWith(expect.stringContaining('boiler 1'))
    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'invalid resource ID' })
    expect(S2DbusTransport).not.toHaveBeenCalled()
    expect(handlers.input).toBeUndefined()
  })

  it('refuses the older $(NAME) form when the variable is not set', () => {
    const { node } = setupNode({ id: 'old-env-res', transport: 'external', controlType: 'none', resourceId: '$(S2_RESOURCE_ID)' })

    expect(node.status).toHaveBeenLastCalledWith({ fill: 'red', shape: 'dot', text: 'resource ID variable not set' })
  })

  it('uses a number from an environment variable as its string form', () => {
    const { node, handlers } = setupNode({ id: 'number-res', transport: 'external', controlType: 'none', resourceId: 42 })
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input(
      { payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } },
      jest.fn(), jest.fn()
    )

    const rmd = outputAt(node, 0).find((m) => (m as { payload?: { message?: { message_type?: string } } }).payload?.message?.message_type === MessageType.RESOURCE_MANAGER_DETAILS) as { payload: { message: Record<string, unknown> } } | undefined
    expect(rmd!.payload.message.resource_id).toBe('42')
  })

  it('releases its claims when its setup throws after claiming', () => {
    mockTransport.connect.mockImplementation(() => { throw new SyntaxError('Invalid URL') })

    expect(() => setupNode({ id: 'throwing-setup-res', transport: 'websocket', controlType: 'none', resourceId: 'rid-setup-throws' })).toThrow('Invalid URL')

    expect(claimResourceId('rid-setup-throws', 'next-rm', 'rm')).toEqual({ claimed: true })
    expect(claimResourceId('rid-setup-throws', 'next-transport', 'transport')).toEqual({ claimed: true })
  })
})

describe('s2-resource - built-in OMBC ModeRequest from behaviour version 0.9.7', () => {
  function selectOmbc (handlers: Record<string, (...args: unknown[]) => void>) {
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) } }, jest.fn(), jest.fn())
  }
  const modeRequestOf = (node: Record<string, unknown>) =>
    outputAt(node, 1).find((m) => (m as { topic?: string }).topic === 'ModeRequest') as { payload: unknown } | undefined

  it('lists the configured modes in the ModeRequest payload', () => {
    const { node, handlers } = setupNode({ id: 'mr-v2', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, version: '0.9.7' })

    selectOmbc(handlers)

    expect(modeRequestOf(node)!.payload).toEqual({ message: expect.stringContaining('ModeConfirmation'), modes: [{ id: 'mode-standby', index: 0, label: 'Standby' }] })
  })

  it('keeps payload null for a node without a version', () => {
    const { node, handlers } = setupNode({ id: 'mr-legacy', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })

    selectOmbc(handlers)

    expect(modeRequestOf(node)!.payload).toBeNull()
  })
})

describe('s2-resource - built-in OMBC waiting status with auto-confirm', () => {
  it('confirms the instruction right away, ending the wait', () => {
    const { node, handlers } = setupNode({ id: 'wait-auto', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, version: '0.9.7', autoConfirmInstructions: true })
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) } }, jest.fn(), jest.fn())

    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.OMBC_INSTRUCTION, message_id: 'oi1', id: 'instr-1', execution_time: new Date().toISOString(), operation_mode_id: 'mode-standby', operation_mode_factor: 1, abnormal_condition: false }) } }, jest.fn(), jest.fn())

    const calls = (node.status as jest.Mock).mock.calls
    const last = calls[calls.length - 1][0] as { fill: string, text: string }
    expect(last.text).toMatch(/Confirmed: Standby$/)
    expect(last.fill).toBe('green')
  })
})

describe('s2-resource - status shows connection and control type', () => {
  const handshake = (handlers: Record<string, (...args: unknown[]) => void>) => {
    handlers.input({ payload: { command: 'Connect', cemId: 'cem-1', keepAliveInterval: 0 } }, jest.fn(), jest.fn())
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.HANDSHAKE_RESPONSE, message_id: 'hr1', selected_protocol_version: '0.0.2-beta' }) } }, jest.fn(), jest.fn())
  }
  const selectOmbc = (handlers: Record<string, (...args: unknown[]) => void>) =>
    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.SELECT_CONTROL_TYPE, message_id: 'sct1', control_type: 'OPERATION_MODE_BASED_CONTROL' }) } }, jest.fn(), jest.fn())
  const lastStatus = (node: Record<string, unknown>) => {
    const calls = (node.status as jest.Mock).mock.calls
    return calls[calls.length - 1][0] as { fill?: string, shape?: string, text?: string }
  }

  it('shows the connection together with the confirmed mode', () => {
    const { node, handlers } = setupNode({ id: 'st-confirmed', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    handshake(handlers)
    selectOmbc(handlers)

    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: { label: 'Standby' } }, jest.fn(), jest.fn())

    expect(lastStatus(node).text).toMatch(/^CEM connected.* \| Confirmed: Standby$/)
    expect(lastStatus(node).fill).toBe('green')
  })

  it('turns yellow while waiting for a ModeConfirmation, keeping the connection text', () => {
    const { node, handlers } = setupNode({ id: 'st-waiting', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION, version: '0.9.7' })
    handshake(handlers)

    selectOmbc(handlers)

    expect(lastStatus(node).text).toMatch(/^CEM connected.* \| waiting for ModeConfirmation$/)
    expect(lastStatus(node).fill).toBe('yellow')
  })

  it('keeps the confirmed mode when the CEM disconnects', () => {
    const { node, handlers } = setupNode({ id: 'st-disconnect', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })
    handshake(handlers)
    selectOmbc(handlers)
    handlers.input({ cemId: 'cem-1', topic: 'ModeConfirmation', payload: { label: 'Standby' } }, jest.fn(), jest.fn())

    handlers.input({ payload: { command: 'Disconnect', cemId: 'cem-1' } }, jest.fn(), jest.fn())

    expect(lastStatus(node).text).toMatch(/^waiting for CEM.* \| Confirmed: Standby$/)
  })

  it('shows only the connection while the control type has nothing to report', () => {
    const { node, handlers } = setupNode({ id: 'st-idle', transport: 'external', controlType: 'ombc', systemDescription: OMBC_SYSTEM_DESCRIPTION })

    handshake(handlers)

    expect(lastStatus(node).text).toMatch(/^CEM connected/)
    expect(lastStatus(node).text).not.toContain('|')
  })

  it('shows an operation mode that happens to be labelled idle', () => {
    const idleMode = JSON.stringify({
      operationModes: [{ id: 'mode-idle', diagnostic_label: 'idle', power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }], abnormal_condition_only: false }],
      transitions: [],
      timers: []
    })
    const { node, handlers } = setupNode({ id: 'st-idle-label', transport: 'external', controlType: 'ombc', systemDescription: idleMode })
    handshake(handlers)
    selectOmbc(handlers)

    handlers.input({ payload: { command: 'Message', cemId: 'cem-1', message: serialize({ message_type: MessageType.OMBC_INSTRUCTION, message_id: 'oi1', id: 'instr-1', execution_time: new Date().toISOString(), operation_mode_id: 'mode-idle', operation_mode_factor: 1, abnormal_condition: false }) } }, jest.fn(), jest.fn())

    expect(lastStatus(node).text).toMatch(/^CEM connected.* \| idle$/)
  })

  it('is unchanged with Control type None', () => {
    const { node, handlers } = setupNode({ id: 'st-none', transport: 'external', controlType: 'none' })

    handshake(handlers)

    expect(lastStatus(node).text).toMatch(/^CEM connected/)
    expect(lastStatus(node).text).not.toContain('|')
  })
})
