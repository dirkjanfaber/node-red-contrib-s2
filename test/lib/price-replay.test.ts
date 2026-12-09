import { replayPrices, priceInstructions } from '../../src/lib/s2/price-replay'

const L1 = 'ELECTRIC.POWER.L1'

function mode (id: string, start: number, end: number, extra: object = {}) {
  return { id, abnormal_condition_only: false, power_ranges: [{ commodity_quantity: L1, start_of_range: start, end_of_range: end }], ...extra }
}

function ombc (...operationModes: object[]) {
  return { message_type: 'OMBC.SystemDescription', operation_modes: operationModes }
}

describe('replayPrices', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const QUARTER = 15 * 60 * 1000
  const profile = [0.30, 0.10, 0.20, 0.40].map((price, i) => ({ start: new Date(Date.UTC(2026, 11, 8) + i * QUARTER).toISOString(), price }))

  it('calls back at each start, sped up, with whether the price is in the cheaper half', () => {
    const calls: boolean[] = []
    replayPrices(profile, 3, (cheap) => calls.push(cheap))

    jest.advanceTimersByTime(0)
    expect(calls).toEqual([false])
    jest.advanceTimersByTime(QUARTER / 3 - 1)
    expect(calls).toEqual([false])
    jest.advanceTimersByTime(QUARTER)
    expect(calls).toEqual([false, true, true, false])
  })

  it.each([
    ['more cheap hours', [0.10, 0.10, 0.10, 0.30], [true, true, true, false]],
    ['more expensive hours', [0.10, 0.30, 0.30, 0.30], [true, false, false, false]],
    ['one price', [0.10, 0.10], [false, false]]
  ])('splits a tariff with %s by its average', (_case, prices, expected) => {
    const calls: boolean[] = []
    replayPrices(prices.map((price, i) => ({ start: i * QUARTER, price })), 1, (cheap) => calls.push(cheap))

    jest.advanceTimersByTime(3 * QUARTER)
    expect(calls).toEqual(expected)
  })

  it.each([0, -1, NaN, Infinity])('refuses speed %s', (speed) => {
    expect(() => replayPrices(profile, speed, () => {})).toThrow('Speed must be a number above 0')
  })

  it.each([null, true, undefined, {}])('refuses %s as a start', (start) => {
    expect(() => replayPrices([{ start, price: 0.10 }, { start: QUARTER, price: 0.20 }], 1, () => {})).toThrow('each start must be a time')
  })

  it('refuses a replay longer than a timer can wait', () => {
    const day = [{ start: 0, price: 0.10 }, { start: 24 * 3600 * 1000, price: 0.20 }]
    expect(() => replayPrices(day, 0.01, () => {})).toThrow('raise the speed')
    expect(() => replayPrices(day, 0.05, () => {})).not.toThrow()
  })

  it('stops', () => {
    const calls: boolean[] = []
    const stop = replayPrices(profile, 1, (cheap) => calls.push(cheap))
    jest.advanceTimersByTime(0)

    stop()

    jest.advanceTimersByTime(4 * QUARTER)
    expect(calls).toEqual([false])
  })

  it('counts a flat profile as expensive, although its sum rounds', () => {
    const calls: boolean[] = []
    replayPrices(Array.from({ length: 24 }, (_, i) => ({ start: i * QUARTER, price: 0.10 })), 1, (cheap) => calls.push(cheap))

    jest.advanceTimersByTime(24 * QUARTER)
    expect(calls).toEqual(Array(24).fill(false))
  })

  it('splits cheap from expensive whatever the unit of the prices', () => {
    const calls: boolean[] = []
    replayPrices([{ start: 0, price: 0.10e-9 }, { start: QUARTER, price: 0.30e-9 }], 1, (cheap) => calls.push(cheap))

    jest.advanceTimersByTime(QUARTER)
    expect(calls).toEqual([true, false])
  })

  it.each([
    ['not an array', { start: 0, price: 1 }, 'prices must be a non-empty array'],
    ['empty', [], 'prices must be a non-empty array'],
    ['a start is not a time', [{ start: 'today', price: 1 }], 'each start must be a time, in order'],
    ['an entry is null', [null], 'each start must be a time, in order'],
    ['the starts are out of order', [{ start: 1000, price: 1 }, { start: 0, price: 2 }], 'each start must be a time, in order'],
    ['a price is not a number', [{ start: 0, price: '0.21' }], 'each price must be a number']
  ])('refuses a profile that is %s', (_case, prices, error) => {
    expect(() => replayPrices(prices, 1, () => {})).toThrow(error)
  })
})

describe('priceInstructions', () => {
  const heater = ombc(mode('off', 0, 0), mode('on', 0, 2500))
  const battery = ombc(mode('idle', 0, 0), mode('charge', 0, 5000), mode('discharge', 0, -5000))

  it.each([
    ['a heater heats when cheap', heater, true, { operationModeId: 'on', operationModeFactor: 1 }],
    ['a heater idles when expensive', heater, false, { operationModeId: 'off', operationModeFactor: 0 }],
    ['a battery charges when cheap', battery, true, { operationModeId: 'charge', operationModeFactor: 1 }],
    ['a battery discharges when expensive', battery, false, { operationModeId: 'discharge', operationModeFactor: 1 }],
    ['the factor with the least power', ombc(mode('low', 3000, 1000)), false, { operationModeId: 'low', operationModeFactor: 1 }],
    ['the factor with the most power', ombc(mode('low', 3000, 1000)), true, { operationModeId: 'low', operationModeFactor: 0 }],
    ['no mode for abnormal conditions only', ombc(mode('off', 0, 0), mode('boost', 0, 9000, { abnormal_condition_only: true })), true, { operationModeId: 'off', operationModeFactor: 0 }],
    ['the electric power over all phases', ombc(
      mode('one-phase', 0, 3000),
      { ...mode('three-phase', 0, 0), power_ranges: ['L1', 'L2', 'L3'].map((phase) => ({ commodity_quantity: `ELECTRIC.POWER.${phase}`, start_of_range: 0, end_of_range: 1500 })) }
    ), true, { operationModeId: 'three-phase', operationModeFactor: 1 }],
    ['no power of other commodities', ombc(
      mode('electric', 0, 1000),
      { ...mode('gas', 0, 0), power_ranges: [{ commodity_quantity: 'HEAT.THERMAL_POWER', start_of_range: 0, end_of_range: 9000 }] }
    ), true, { operationModeId: 'electric', operationModeFactor: 1 }]
  ])('OMBC: %s', (_case, description, cheap, expected) => {
    expect(priceInstructions(description, undefined, cheap)).toEqual([expected])
  })

  it('OMBC: none when every mode is for abnormal conditions only', () => {
    expect(priceInstructions(ombc(mode('boost', 0, 9000, { abnormal_condition_only: true })), undefined, true)).toEqual([])
  })

  // Charging a full battery takes no power, so idling, listed first, wins there
  function frbcMode (id: string, powerBelow90: number, powerAbove90: number) {
    const element = (start: number, end: number, power: number) => ({
      fill_level_range: { start_of_range: start, end_of_range: end },
      power_ranges: [{ commodity_quantity: L1, start_of_range: 0, end_of_range: power }]
    })
    return { id, abnormal_condition_only: false, elements: [element(0, 90, powerBelow90), element(90, 100, powerAbove90)] }
  }
  const frbc = {
    message_type: 'FRBC.SystemDescription',
    actuators: [
      { id: 'battery', operation_modes: [frbcMode('idle', 0, 0), frbcMode('charge', 5000, 0)] },
      { id: 'heater', operation_modes: [frbcMode('heat', 2000, 2000), frbcMode('off', 0, 0)] }
    ]
  }

  it('FRBC: leaves out a mode without an element for the fill level', () => {
    const element = (start: number, end: number, power: number) => ({
      fill_level_range: { start_of_range: start, end_of_range: end },
      power_ranges: [{ commodity_quantity: L1, start_of_range: 0, end_of_range: power }]
    })
    const battery = {
      message_type: 'FRBC.SystemDescription',
      actuators: [{
        id: 'battery',
        operation_modes: [
          { id: 'charge', abnormal_condition_only: false, elements: [element(0, 80, 5000)] },
          { id: 'idle', abnormal_condition_only: false, elements: [element(0, 100, 0)] }
        ]
      }]
    }
    expect(priceInstructions(battery, 90, true)).toEqual([{ actuatorId: 'battery', operationModeId: 'idle', operationModeFactor: 0 }])
    expect(priceInstructions(battery, 50, true)).toEqual([{ actuatorId: 'battery', operationModeId: 'charge', operationModeFactor: 1 }])
  })

  it('FRBC: no instruction when no mode has an element for a fill level inside the storage range', () => {
    const element = (start: number, end: number) => ({
      fill_level_range: { start_of_range: start, end_of_range: end },
      power_ranges: [{ commodity_quantity: L1, start_of_range: 0, end_of_range: 5000 }]
    })
    const battery = {
      message_type: 'FRBC.SystemDescription',
      storage: { fill_level_range: { start_of_range: 0, end_of_range: 100 } },
      actuators: [{ id: 'battery', operation_modes: [{ id: 'charge', abnormal_condition_only: false, elements: [element(0, 80)] }] }]
    }
    expect(priceInstructions(battery, 90, true)).toEqual([])
    expect(priceInstructions(battery, 120, true)).toEqual([{ actuatorId: 'battery', operationModeId: 'charge', operationModeFactor: 1 }])
  })

  it('counts a 3_PHASE_SYMMETRIC range as the power, not added to the phases', () => {
    const range = (commodity: string, power: number) => ({ commodity_quantity: commodity, start_of_range: 0, end_of_range: power })
    const ombc = {
      message_type: 'OMBC.SystemDescription',
      operation_modes: [
        { id: 'both', abnormal_condition_only: false, power_ranges: [range('ELECTRIC.POWER.3_PHASE_SYMMETRIC', 3000), range(L1, 1000), range('ELECTRIC.POWER.L2', 1000), range('ELECTRIC.POWER.L3', 1000)] },
        { id: 'more', abnormal_condition_only: false, power_ranges: [range('ELECTRIC.POWER.3_PHASE_SYMMETRIC', 4000)] }
      ]
    }
    expect(priceInstructions(ombc, undefined, true)).toEqual([{ operationModeId: 'more', operationModeFactor: 1 }])
  })

  it.each([
    ['unknown', undefined, 'charge'],
    ['below 90', 50, 'charge'],
    ['above 90', 95, 'idle'],
    ['above the range', 120, 'idle']
  ])('FRBC: one instruction per actuator, by the element nearest to a fill level %s', (_case, fillLevel, batteryMode) => {
    expect(priceInstructions(frbc, fillLevel, true)).toEqual([
      { actuatorId: 'battery', operationModeId: batteryMode, operationModeFactor: batteryMode === 'charge' ? 1 : 0 },
      { actuatorId: 'heater', operationModeId: 'heat', operationModeFactor: 1 }
    ])
  })
})
