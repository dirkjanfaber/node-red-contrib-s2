/**
 * Integration tests for S2CemSimulator: real resource managers (S2ResourceManager behind an
 * S2WebSocketTransport, wired as the s2-websocket node does) connect to it over localhost.
 */

import { S2CemSimulator, CemSimulatorLogEntry, S2CemSimulatorOptions } from '../../src/lib/s2/cem-simulator'
import { S2ResourceManager } from '../../src/lib/s2/resource-manager'
import { S2WebSocketTransport } from '../../src/lib/transport/websocket'
import { ControlType } from '../../src/lib/s2/messages'
import { NodeMessage } from '../../src/types/node-red'
import WebSocket from 'ws'
import { randomUUID } from 'crypto'

jest.setTimeout(10_000)

const OMBC = ControlType.OMBC
const FRBC = ControlType.FRBC
const PEBC = ControlType.PEBC
const COMMODITY = 'ELECTRIC.POWER.3_PHASE_SYMMETRIC'

interface TestRm {
  rm: S2ResourceManager
  fromCem: NodeMessage[]
  close: () => void
}

let sim: S2CemSimulator
let log: CemSimulatorLogEntry[]
let warnings: string[]
let rms: TestRm[]

async function startSim (options: Partial<S2CemSimulatorOptions> = {}): Promise<number> {
  log = []
  warnings = []
  sim = new S2CemSimulator({ port: 0, onMessage: (e) => log.push(e), onWarn: (w) => warnings.push(w), ...options })
  return sim.start()
}

function connectRm (port: number, availableControlTypes: string[], resourceId = 'rm-1'): TestRm {
  const fromCem: NodeMessage[] = []
  const context: Record<string, unknown> = {}
  const transport = new S2WebSocketTransport({ url: `ws://127.0.0.1:${port}/${resourceId}` })
  const rm = new S2ResourceManager({
    rmDetails: { resourceId, name: 'Test RM', roles: [{ role: 'ENERGY_CONSUMER', commodity: 'ELECTRICITY' }], availableControlTypes, providesForecast: false },
    nodeId: resourceId,
    onSendToTransport: (msg) => {
      const payload = msg?.payload as { s2Signal?: string, message?: object } | undefined
      if (payload?.s2Signal === 'Message') transport.send(JSON.stringify(payload.message))
    },
    onEmitToCem: (msg) => { if (msg) fromCem.push(msg) },
    onStatus: () => {},
    onLog: () => {},
    onWarn: () => {},
    onError: (e) => { throw new Error(e) },
    getContextValue: (key) => context[key],
    setContextValue: (key, value) => { context[key] = value },
    resolveContextTemplate: (t) => t
  })
  // s2-pebc pushes the constraints the session sends when PEBC is selected.
  rm.handleInput({ payload: { command: 'PowerConstraints', constraints: { commodityQuantity: COMMODITY, minPower: -10000, maxPower: 10000 } } }, () => {})
  transport.on('open', () => rm.handleInput({ payload: { command: 'Connect', cemId: 'cem', keepAliveInterval: 0 } }, () => {}))
  transport.on('message', (raw: string) => rm.handleInput({ payload: { command: 'Message', cemId: 'cem', message: raw } }, () => {}))
  transport.connect()
  const testRm = { rm, fromCem, close: () => { transport.disconnect(); rm.close() } }
  rms.push(testRm)
  return testRm
}

async function waitFor (condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor: timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function received (rm: TestRm, topic: string): Record<string, unknown> | undefined {
  return rm.fromCem.find(m => m.topic === topic)?.payload as Record<string, unknown> | undefined
}

function selected (rm: TestRm): unknown {
  return received(rm, 'SelectControlType')?.control_type
}

beforeEach(() => { rms = [] })

afterEach(async () => {
  rms.forEach(rm => rm.close())
  await sim.stop()
})

describe('S2CemSimulator', () => {
  it.each([
    [OMBC, { operationModeId: 'mode-1', operationModeFactor: 0.5 }, { operation_mode_id: 'mode-1', operation_mode_factor: 0.5 }],
    [FRBC, { actuatorId: 'act-1', operationModeId: 'mode-1' }, { actuator_id: 'act-1', operation_mode: 'mode-1', operation_mode_factor: 1 }],
    [PEBC, { lowerLimit: -8000, upperLimit: 0 }, {
      power_envelopes: [expect.objectContaining({ commodity_quantity: COMMODITY, power_envelope_elements: [{ duration: 900000, lower_limit: -8000, upper_limit: 0 }] })]
    }]
  ])('selects %s and sends its instruction', async (controlType, input, expected) => {
    const rm = connectRm(await startSim(), [controlType])
    await waitFor(() => selected(rm) === controlType)
    // A PEBC instruction refers to the PEBC.PowerConstraints that follow the selection.
    await waitFor(() => controlType !== PEBC || log.some(e => e.message.message_type === 'PEBC.PowerConstraints'))

    sim.handleCommand('Instruction', input)

    const messageType = controlType === OMBC ? 'OMBC.Instruction' : controlType === FRBC ? 'FRBC.Instruction' : 'PEBC.Instruction'
    await waitFor(() => received(rm, messageType) !== undefined)
    expect(received(rm, messageType)).toEqual(expect.objectContaining({ abnormal_condition: false, ...expected }))
    // The resource manager accepts it
    await waitFor(() => log.some(e => e.direction === 'received' && e.message.status_type === 'ACCEPTED'))
  })

  it('answers every message from the resource manager with ReceptionStatus OK', async () => {
    connectRm(await startSim(), [OMBC])
    await waitFor(() => log.some(e => e.message.message_type === 'SelectControlType'))

    const fromRm = log.filter(e => e.direction === 'received' && e.message.message_type !== 'ReceptionStatus')
    const answers = log.filter(e => e.direction === 'sent' && e.message.message_type === 'ReceptionStatus')
    expect(answers.map(e => [e.message.subject_message_id, e.message.status])).toEqual(fromRm.map(e => [e.message.message_id, 'OK']))
    expect(fromRm.map(e => e.message.message_type)).toEqual(['Handshake', 'ResourceManagerDetails'])
    expect(log.filter(e => e.direction === 'sent').map(e => e.message.message_type)).toEqual(
      ['ReceptionStatus', 'Handshake', 'HandshakeResponse', 'ReceptionStatus', 'SelectControlType'])
    expect(log.every(e => e.resourceId === undefined || e.resourceId === 'rm-1')).toBe(true)
  })

  it('answers a message that fails the S2 schema with INVALID_MESSAGE', async () => {
    const port = await startSim()
    const transport = new S2WebSocketTransport({ url: `ws://127.0.0.1:${port}/` })
    await new Promise<void>(resolve => { transport.once('open', resolve); transport.connect() })
    const answer = new Promise<string>(resolve => transport.once('message', resolve))
    transport.send(JSON.stringify({ message_type: 'Handshake', message_id: 'a1b2c3d4-e5f6-4890-abcd-ef1234567890' }))

    expect(JSON.parse(await answer)).toEqual(expect.objectContaining({ status: 'INVALID_MESSAGE', subject_message_id: 'a1b2c3d4-e5f6-4890-abcd-ef1234567890' }))
    transport.disconnect()
  })

  it.each([
    ['auto', [ControlType.NOT_CONTROLABLE, PEBC, OMBC], PEBC],
    [OMBC, [PEBC, OMBC], OMBC]
  ])('with control type %s selects from %j: %s', async (controlType, offered, expected) => {
    const rm = connectRm(await startSim({ controlType }), offered)
    await waitFor(() => selected(rm) !== undefined)
    expect(selected(rm)).toBe(expected)
  })

  it('selects nothing, with a warning, when the resource manager does not offer the control type', async () => {
    connectRm(await startSim({ controlType: FRBC }), [OMBC])
    await waitFor(() => warnings.length > 0)
    expect(warnings[0]).toMatch(/rm-1 offers OPERATION_MODE_BASED_CONTROL/)
    expect(log.some(e => e.message.message_type === 'SelectControlType')).toBe(false)
  })

  it('selects another control type on SelectControlType', async () => {
    const rm = connectRm(await startSim(), [OMBC, FRBC])
    await waitFor(() => selected(rm) === OMBC)

    sim.handleCommand('SelectControlType', { controlType: FRBC })

    await waitFor(() => rm.fromCem.filter(m => m.topic === 'SelectControlType').length === 2)
    expect(rm.fromCem.filter(m => m.topic === 'SelectControlType').map(m => (m.payload as Record<string, unknown>).control_type)).toEqual([OMBC, FRBC])
  })

  it('keeps its selection while the resource manager still offers it', async () => {
    const rm = connectRm(await startSim(), [OMBC, FRBC])
    await waitFor(() => selected(rm) === OMBC)
    sim.handleCommand('SelectControlType', { controlType: FRBC })

    const sentSelections = (): unknown[] => log.filter(e => e.direction === 'sent' && e.message.message_type === 'SelectControlType').map(e => e.message.control_type)
    for (const offered of [[OMBC, FRBC], [OMBC]]) {
      const details = log.filter(e => e.message.message_type === 'ResourceManagerDetails').length
      rm.rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: offered } }, () => {})
      await waitFor(() => log.filter(e => e.message.message_type === 'ResourceManagerDetails').length > details)
    }

    expect(sentSelections()).toEqual([OMBC, FRBC, OMBC])
  })

  it('sends no more instructions once the resource manager withdraws the selected control type', async () => {
    const rm = connectRm(await startSim({ controlType: FRBC }), [OMBC, FRBC])
    await waitFor(() => selected(rm) === FRBC)

    rm.rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: [OMBC] } }, () => {})

    await waitFor(() => warnings.length > 0)
    expect(() => sim.handleCommand('Instruction', { actuatorId: 'act-1', operationModeId: 'mode-1' })).toThrow('has NO_SELECTION selected')
  })

  it('waits for new power constraints after PEBC is selected again', async () => {
    const rm = connectRm(await startSim(), [PEBC, OMBC])
    await waitFor(() => log.some(e => e.message.message_type === 'PEBC.PowerConstraints'))
    sim.handleCommand('SelectControlType', { controlType: OMBC })

    sim.handleCommand('SelectControlType', { controlType: PEBC })

    expect(() => sim.handleCommand('Instruction', { lowerLimit: 0, upperLimit: 0 })).toThrow('rm-1 sent no PEBC.PowerConstraints yet')
    await waitFor(() => rm.fromCem.filter(m => m.topic === 'SelectControlType').length === 3)
  })

  it('sends to the resource manager named by resourceId, and needs it when several are connected', async () => {
    const port = await startSim()
    const first = connectRm(port, [OMBC], 'rm-1')
    const second = connectRm(port, [OMBC], 'rm-2')
    await waitFor(() => selected(first) !== undefined && selected(second) !== undefined)

    expect(() => sim.handleCommand('Instruction', { operationModeId: 'mode-1' })).toThrow('2 resource managers are connected: set msg.resourceId')
    sim.handleCommand('Instruction', { operationModeId: 'mode-1' }, 'rm-2')

    await waitFor(() => received(second, 'OMBC.Instruction') !== undefined)
    expect(received(first, 'OMBC.Instruction')).toBeUndefined()
  })

  it('tags the ResourceManagerDetails and its ReceptionStatus with the resource ID', async () => {
    const rm = connectRm(await startSim(), [OMBC])
    await waitFor(() => selected(rm) !== undefined)
    const details = log.find(e => e.message.message_type === 'ResourceManagerDetails')!
    const answer = log.find(e => e.message.message_type === 'ReceptionStatus' && e.message.subject_message_id === details.message.message_id)
    expect(details.resourceId).toBe('rm-1')
    expect(answer?.resourceId).toBe('rm-1')
  })

  // A bare client, for messages S2ResourceManager would never send
  async function rawClient (port: number): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`)
    await new Promise(resolve => ws.once('open', resolve))
    return ws
  }

  it('takes the resource ID of a ResourceManagerDetails only when it is valid', async () => {
    const port = await startSim()
    const rm = connectRm(port, [OMBC])
    await waitFor(() => selected(rm) !== undefined)
    const ws = await rawClient(port)
    ws.send(JSON.stringify({ message_type: 'ResourceManagerDetails', message_id: randomUUID(), resource_id: 'rm-x' }))
    await waitFor(() => log.some(e => e.direction === 'sent' && e.message.status === 'INVALID_MESSAGE'))

    expect(log.find(e => e.direction === 'received' && e.message.resource_id === 'rm-x')?.resourceId).toBe('rm-x')
    expect(() => sim.handleCommand('Instruction', { operationModeId: 'mode-1' }, 'rm-x')).toThrow('No resource manager with resource ID rm-x')
    // The invalid client has no resource ID, so the one valid resource manager is the target
    sim.handleCommand('Instruction', { operationModeId: 'mode-1' })
    await waitFor(() => received(rm, 'OMBC.Instruction') !== undefined)
    ws.terminate()
  })

  it('closes the connection, with a warning, when the Handshake offers no version it speaks', async () => {
    const ws = await rawClient(await startSim())
    const closed = new Promise(resolve => ws.once('close', resolve))
    ws.send(JSON.stringify({ message_type: 'Handshake', message_id: randomUUID(), role: 'RM', supported_protocol_versions: ['9.9.9'] }))
    await closed
    expect(warnings).toEqual([expect.stringContaining('offers S2 9.9.9, but the simulator speaks 0.0.2-beta only')])
    expect(log.some(e => e.message.message_type === 'HandshakeResponse')).toBe(false)
  })

  it('sends to the new connection of a resource manager that reconnects before its old one closed', async () => {
    const counts: number[] = []
    const port = await startSim({ onConnectionCount: (count) => counts.push(count) })
    const old = connectRm(port, [OMBC])
    await waitFor(() => selected(old) !== undefined)
    const renewed = connectRm(port, [OMBC])
    await waitFor(() => selected(renewed) !== undefined)

    // The old connection is dropped, so one resource manager is connected, not two
    expect(counts[counts.length - 1]).toBe(1)
    sim.handleCommand('Instruction', { operationModeId: 'mode-1' })
    await waitFor(() => received(renewed, 'OMBC.Instruction') !== undefined)
    expect(received(old, 'OMBC.Instruction')).toBeUndefined()
  })

  it.each([
    ['no resource manager is connected', [], 'Instruction', {}, 'No resource manager is connected'],
    ['the topic is unknown', [], 'Revoke', {}, 'Unknown topic Revoke'],
    ['executionTime is not a time', [OMBC], 'Instruction', { operationModeId: 'mode-1', executionTime: 'now' }, 'executionTime now is not a time'],
    ['executionTime is neither a string nor a number', [OMBC], 'Instruction', { operationModeId: 'mode-1', executionTime: true }, 'executionTime true is not a time'],
    ['a number would be null in JSON', [OMBC], 'Instruction', { operationModeId: 'mode-1', operationModeFactor: NaN }, 'OMBC.Instruction failed S2 schema validation, not sent'],
    ['a required field is missing', [OMBC], 'Instruction', {}, "OMBC.Instruction failed S2 schema validation, not sent: (root) must have required property 'operation_mode_id'"],
    ['the selected control type takes no instructions', [ControlType.NOT_CONTROLABLE], 'Instruction', {}, 'rm-1 has NO_SELECTION selected']
  ])('refuses a command when %s', async (_case, offered, topic, payload, error) => {
    const port = await startSim()
    if (offered.length > 0) {
      connectRm(port, offered)
      await waitFor(() => log.some(e => e.message.message_type === 'ResourceManagerDetails'))
    }
    expect(() => sim.handleCommand(topic, payload)).toThrow(error)
  })
})

describe('S2CemSimulator price replay', () => {
  const HOUR = 3600 * 1000
  // An hour replays in 1 ms
  const SPEED = HOUR
  const prices = [0.30, 0.10, 0.20, 0.40].map((price, i) => ({ start: i * HOUR, price }))
  const power = (id: string, end: number) => ({ id, abnormal_condition_only: false, power_ranges: [{ commodity_quantity: COMMODITY, start_of_range: 0, end_of_range: end }] })
  const element = (end: number) => ({ fill_level_range: { start_of_range: 0, end_of_range: 100 }, fill_rate: { start_of_range: 0, end_of_range: end / 1000 }, power_ranges: [{ commodity_quantity: COMMODITY, start_of_range: 0, end_of_range: end }] })
  const frbcMode = (id: string, end: number) => ({ id, abnormal_condition_only: false, elements: [element(end)] })

  const systemDescriptions: Record<string, object> = {
    [OMBC]: { ombc: { operationModes: [power('off', 0), power('on', 2500)] } },
    [FRBC]: {
      frbc: {
        systemDescription: {
          actuators: [{ id: 'battery', supported_commodities: ['ELECTRICITY'], operation_modes: [frbcMode('charge', 5000), frbcMode('discharge', -5000)], transitions: [], timers: [] }],
          storage: { fill_level_range: { start_of_range: 0, end_of_range: 100 }, provides_leakage_behaviour: false, provides_fill_level_target_profile: false, provides_usage_forecast: false }
        }
      }
    }
  }

  async function connectWithSystemDescription (port: number, controlType: string, resourceId = 'rm-1'): Promise<TestRm> {
    const rm = connectRm(port, [controlType], resourceId)
    await waitFor(() => selected(rm) === controlType)
    rm.rm.handleInput({ payload: { command: 'SystemDescription', cemId: 'cem', controlType, ...systemDescriptions[controlType] } }, () => {})
    return rm
  }

  function instructions (rm: TestRm, topic: string): unknown[] {
    return rm.fromCem.filter(m => m.topic === topic).map(m => {
      const { actuator_id: actuatorId, operation_mode_id: ombcMode, operation_mode: frbcMode } = m.payload as Record<string, string>
      return actuatorId ? [actuatorId, frbcMode] : ombcMode
    })
  }

  it('instructs OMBC and FRBC resource managers by the price', async () => {
    const port = await startSim({ speed: SPEED })
    const boiler = await connectWithSystemDescription(port, OMBC, 'boiler')
    const battery = await connectWithSystemDescription(port, FRBC, 'battery')
    await waitFor(() => log.filter(e => e.message.message_type.endsWith('SystemDescription')).length === 2)

    sim.handleCommand('PriceProfile', { prices })

    // Only when the price turns cheap or expensive
    await waitFor(() => instructions(boiler, 'OMBC.Instruction').length === 3 && instructions(battery, 'FRBC.Instruction').length === 3)
    expect(instructions(boiler, 'OMBC.Instruction')).toEqual(['off', 'on', 'off'])
    expect(instructions(battery, 'FRBC.Instruction')).toEqual([['battery', 'discharge'], ['battery', 'charge'], ['battery', 'discharge']])
  })

  it('instructs a resource manager that sends its system description during the replay', async () => {
    const port = await startSim({ speed: SPEED })
    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.10 }, { start: HOUR, price: 0.30 }] })
    await new Promise(resolve => setTimeout(resolve, 10))

    const boiler = await connectWithSystemDescription(port, OMBC)

    await waitFor(() => instructions(boiler, 'OMBC.Instruction').length === 1)
    expect(instructions(boiler, 'OMBC.Instruction')).toEqual(['off'])
  })

  it('stops instructing a resource manager that withdraws the selected control type', async () => {
    const errors: Error[] = []
    const port = await startSim({ speed: SPEED, controlType: OMBC, onError: (err) => errors.push(err) })
    const rm = connectRm(port, [OMBC, FRBC])
    await waitFor(() => selected(rm) === OMBC)
    rm.rm.handleInput({ payload: { command: 'SystemDescription', cemId: 'cem', controlType: OMBC, ...systemDescriptions[OMBC] } }, () => {})
    await waitFor(() => log.some(e => e.message.message_type === 'OMBC.SystemDescription'))
    rm.rm.handleInput({ payload: { command: 'SetAvailableControlTypes', availableControlTypes: [FRBC] } }, () => {})
    await waitFor(() => warnings.length > 0)

    sim.handleCommand('PriceProfile', { prices })

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(errors).toEqual([])
    expect(instructions(rm, 'OMBC.Instruction')).toEqual([])
  })

  it('instructs at the first price of a new profile, also when it is as cheap as the last', async () => {
    const boiler = await connectWithSystemDescription(await startSim({ speed: 1 }), OMBC)
    await waitFor(() => log.some(e => e.message.message_type === 'OMBC.SystemDescription'))

    // One price is never below its own average: expensive
    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.10 }] })
    await waitFor(() => instructions(boiler, 'OMBC.Instruction').length === 1)
    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.20 }] })

    await waitFor(() => instructions(boiler, 'OMBC.Instruction').length === 2)
    expect(instructions(boiler, 'OMBC.Instruction')).toEqual(['off', 'off'])
  })

  it('instructs FRBC again for the first fill level it reports', async () => {
    const port = await startSim({ speed: 1 })
    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.10 }, { start: HOUR, price: 0.30 }] })
    const rm = connectRm(port, [FRBC])
    await waitFor(() => selected(rm) === FRBC)
    // Charging stops above 50 %, so a full battery takes the most power by trickling
    const half = (start: number, end: number, power: number) => ({ fill_level_range: { start_of_range: start, end_of_range: end }, fill_rate: { start_of_range: 0, end_of_range: power / 1000 }, power_ranges: [{ commodity_quantity: COMMODITY, start_of_range: 0, end_of_range: power }] })
    const actuator = {
      id: 'battery',
      supported_commodities: ['ELECTRICITY'],
      operation_modes: [
        { id: 'charge', abnormal_condition_only: false, elements: [half(0, 50, 5000), half(50, 100, 0)] },
        { id: 'trickle', abnormal_condition_only: false, elements: [half(0, 50, 1000), half(50, 100, 1000)] }
      ],
      transitions: [],
      timers: []
    }
    const storage = (systemDescriptions[FRBC] as { frbc: { systemDescription: { storage: object } } }).frbc.systemDescription.storage
    rm.rm.handleInput({ payload: { command: 'SystemDescription', cemId: 'cem', controlType: FRBC, frbc: { systemDescription: { actuators: [actuator], storage } } } }, () => {})
    await waitFor(() => instructions(rm, 'FRBC.Instruction').length === 1)

    rm.rm.handleInput({ payload: { command: 'UpdateStatus', cemId: 'cem', controlType: FRBC, frbc: { storageStatus: { presentFillLevel: 95 } } } }, () => {})
    await waitFor(() => instructions(rm, 'FRBC.Instruction').length === 2)
    rm.rm.handleInput({ payload: { command: 'UpdateStatus', cemId: 'cem', controlType: FRBC, frbc: { storageStatus: { presentFillLevel: 96 } } } }, () => {})

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(instructions(rm, 'FRBC.Instruction')).toEqual([['battery', 'charge'], ['battery', 'trickle']])
  })

  it('does not instruct by a system description from before another selection', async () => {
    const port = await startSim({ speed: 1, controlType: OMBC })
    const rm = connectRm(port, [OMBC, FRBC])
    await waitFor(() => selected(rm) === OMBC)
    rm.rm.handleInput({ payload: { command: 'SystemDescription', cemId: 'cem', controlType: OMBC, ...systemDescriptions[OMBC] } }, () => {})
    await waitFor(() => log.some(e => e.message.message_type === 'OMBC.SystemDescription'))
    sim.handleCommand('SelectControlType', { controlType: FRBC })
    sim.handleCommand('SelectControlType', { controlType: OMBC })
    await waitFor(() => selected(rm) === OMBC && log.filter(e => e.message.message_type === 'SelectControlType').length === 3)

    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.10 }] })

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(instructions(rm, 'OMBC.Instruction')).toEqual([])
  })

  it('reports no error for a resource manager with PEBC selected', async () => {
    const errors: Error[] = []
    const port = await startSim({ speed: SPEED, controlType: PEBC, onError: (err) => errors.push(err) })
    const rm = connectRm(port, [PEBC])
    await waitFor(() => selected(rm) === PEBC)

    sim.handleCommand('PriceProfile', { prices })

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(errors).toEqual([])
  })

  it('replaces the replay with a new profile', async () => {
    const boiler = await connectWithSystemDescription(await startSim({ speed: 1 }), OMBC)
    await waitFor(() => log.some(e => e.message.message_type === 'OMBC.SystemDescription'))

    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.10 }, { start: 50, price: 0.30 }] })
    sim.handleCommand('PriceProfile', { prices: [{ start: 0, price: 0.30 }, { start: HOUR, price: 0.10 }] })

    await new Promise(resolve => setTimeout(resolve, 100))
    expect(instructions(boiler, 'OMBC.Instruction')).toEqual(['off'])
  })
})
