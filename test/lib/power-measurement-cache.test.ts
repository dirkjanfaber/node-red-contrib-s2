import { PowerMeasurementCache, resolveMeasurementProps } from '../../src/lib/s2/power-measurement-cache'

describe('resolveMeasurementProps', () => {
  it('resolves L1_L2_L3 with nrOfPhases: 1 to a single key/commodity for the wired phase', () => {
    expect(resolveMeasurementProps('L1_L2_L3', 1, 2)).toEqual({ 'Ac/L2/Power': 'ELECTRIC.POWER.L2' })
  })

  it('resolves L1_L2_L3 with nrOfPhases: 3 to three keys', () => {
    expect(resolveMeasurementProps('L1_L2_L3', 3)).toEqual({
      'Ac/L1/Power': 'ELECTRIC.POWER.L1',
      'Ac/L2/Power': 'ELECTRIC.POWER.L2',
      'Ac/L3/Power': 'ELECTRIC.POWER.L3'
    })
  })

  it('resolves 3_PHASE_SYMMETRIC to a single Ac/Power key regardless of nrOfPhases', () => {
    expect(resolveMeasurementProps('3_PHASE_SYMMETRIC', 1)).toEqual({ 'Ac/Power': 'ELECTRIC.POWER.3_PHASE_SYMMETRIC' })
    expect(resolveMeasurementProps('3_PHASE_SYMMETRIC', 3)).toEqual({ 'Ac/Power': 'ELECTRIC.POWER.3_PHASE_SYMMETRIC' })
  })

  it('resolves an unrecognized/empty measurementType to no props', () => {
    expect(resolveMeasurementProps('')).toEqual({})
    expect(resolveMeasurementProps('nonsense')).toEqual({})
  })
})

describe('PowerMeasurementCache - raw D-Bus-key input (unchanged shape)', () => {
  it('caches a matching key and returns it in raw', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ 'Ac/L2/Power': 1500 })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 1500, 'Ac/Power': 1500 })
  })

  it('returns null when the payload matches no configured key and has no values field', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    expect(cache.update({ somethingElse: 1 })).toBeNull()
  })

  it('returns null for a measurementType of "" (None)', () => {
    const cache = new PowerMeasurementCache('')
    expect(cache.update({ 'Ac/Power': 1500 })).toBeNull()
  })

  it('accepts the generic Ac/Power key as an alias for the wired phase on a single-phase device', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ 'Ac/Power': 1500 })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 1500, 'Ac/Power': 1500 })
  })

  it('prefers the explicit wired-phase key over Ac/Power when both are present', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ 'Ac/L2/Power': 10, 'Ac/Power': 999 })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 10, 'Ac/Power': 10 })
  })

  it('does not accept the generic Ac/Power key on a multi-phase device (ambiguous)', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    expect(cache.update({ 'Ac/Power': 1500 })).toBeNull()
  })
})

describe('PowerMeasurementCache - values shape, L1_L2_L3, nrOfPhases: 1', () => {
  it('scalar values maps to the wired phase and aggregates into Ac/Power', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ values: 10 })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 10, 'Ac/Power': 10 })
    expect(update?.warning).toBeUndefined()
  })

  it('uses the respective wired phase from a three-element array', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ values: [11, 22, 33] })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 22, 'Ac/Power': 22 })
    expect(update?.warning).toMatch(/wired phase/)
  })

  it('accepts a one-element array for a single-phase device', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ values: [11] })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 11, 'Ac/Power': 11 })
    expect(update?.warning).toBeUndefined()
  })

  it('accepts commodityPower values and uses the wired commodity', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({ commodityPower: [
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 11 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 22 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 33 }
    ] })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 22, 'Ac/Power': 22 })
  })

  it('prefers values over commodityPower when both are present', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 1, 2)
    const update = cache.update({
      values: 10,
      commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.L2', value: 99 }]
    })
    expect(update?.raw).toEqual({ 'Ac/L2/Power': 10, 'Ac/Power': 10 })
  })
})

describe('PowerMeasurementCache - values shape, L1_L2_L3, nrOfPhases: 3', () => {
  it('array values of matching length maps element-by-element and aggregates', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    const update = cache.update({ values: [11, 22, 33] })
    expect(update?.raw).toEqual({ 'Ac/L1/Power': 11, 'Ac/L2/Power': 22, 'Ac/L3/Power': 33, 'Ac/Power': 66 })
  })

  it('accepts three per-phase commodityPower values', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    const update = cache.update({ commodityPower: [
      { commodity_quantity: 'ELECTRIC.POWER.L1', value: 11 },
      { commodity_quantity: 'ELECTRIC.POWER.L2', value: 22 },
      { commodity_quantity: 'ELECTRIC.POWER.L3', value: 33 }
    ] })
    expect(update?.raw).toEqual({ 'Ac/L1/Power': 11, 'Ac/L2/Power': 22, 'Ac/L3/Power': 33, 'Ac/Power': 66 })
  })

  it('divides a scalar equally across all three phases with a warning', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    const update = cache.update({ values: 9 })
    expect(update?.raw).toEqual({ 'Ac/L1/Power': 3, 'Ac/L2/Power': 3, 'Ac/L3/Power': 3, 'Ac/Power': 9 })
    expect(update?.warning).toMatch(/divided/)
  })

  it('an array of the wrong length is rejected with a warning', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    const update = cache.update({ values: [1, 2] })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/exactly 3 numbers/)
  })

  it('defaults null values to zero without a warning', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    const update = cache.update({ values: null })
    expect(update?.raw).toEqual({ 'Ac/L1/Power': 0, 'Ac/L2/Power': 0, 'Ac/L3/Power': 0, 'Ac/Power': 0 })
    expect(update?.warning).toBeUndefined()
  })

  it('rejects an explicit undefined value', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: undefined })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/exactly 3 numbers/)
  })
})

describe('PowerMeasurementCache - Ac/Power aggregation (L1_L2_L3)', () => {
  it('sums only the currently-known phases, unset phases contributing 0', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)

    const first = cache.update({ 'Ac/L1/Power': 100 })
    expect(first?.raw).toEqual({ 'Ac/L1/Power': 100, 'Ac/Power': 100 })

    const second = cache.update({ 'Ac/L2/Power': 200 })
    expect(second?.raw).toEqual({ 'Ac/L2/Power': 200, 'Ac/Power': 300 })
  })

  it('does not touch Ac/Power when the update matched nothing', () => {
    const cache = new PowerMeasurementCache('L1_L2_L3', 3)
    expect(cache.update({ irrelevant: 1 })).toBeNull()
  })
})

describe('PowerMeasurementCache - 3_PHASE_SYMMETRIC', () => {
  it('a scalar (raw-key shape) splits evenly across per-phase properties', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ 'Ac/Power': 9 })
    expect(update?.raw).toEqual({ 'Ac/Power': 9, 'Ac/L1/Power': 3, 'Ac/L2/Power': 3, 'Ac/L3/Power': 3 })
  })

  it('a scalar (values shape) also splits evenly', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: 9 })
    expect(update?.raw).toEqual({ 'Ac/Power': 9, 'Ac/L1/Power': 3, 'Ac/L2/Power': 3, 'Ac/L3/Power': 3 })
  })

  it('accepts a symmetric commodityPower value', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ commodityPower: [
      { commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 90 }
    ] })
    expect(update?.raw).toMatchObject({ 'Ac/Power': 90 })
  })

  it('accepts the native S2 shape under values too, as s2-ombc does', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC')
    const update = cache.update({ values: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 1500 }] })
    expect(update?.raw).toEqual({ 'Ac/Power': 1500, 'Ac/L1/Power': 500, 'Ac/L2/Power': 500, 'Ac/L3/Power': 500 })
    expect(update?.warning).toBeUndefined()
  })

  it.each([
    ['3_PHASE_SYMMETRIC', 3, 1, { values: [{ commodity_quantity: 'ELECTRIC.POWER.L4', value: 1 }] }, 'values has no entry for the configured power measurement (ELECTRIC.POWER.3_PHASE_SYMMETRIC)'],
    ['L1_L2_L3', 1, 2, { commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.L1', value: 1 }] }, 'commodityPower has no entry for the configured power measurement (ELECTRIC.POWER.L2)'],
    ['L1_L2_L3', 3, 1, { values: [{ commodity_quantity: 'ELECTRIC.POWER.L1', value: 1 }, null] }, 'values must be a non-empty array of { commodity_quantity, value } entries']
  ])('warns about S2 entries it cannot use (%s, %i phases, wired to L%i)', (measurementType, nrOfPhases, phaseSetting, payload, warning) => {
    const update = new PowerMeasurementCache(measurementType, nrOfPhases, phaseSetting).update(payload)
    expect(update).toEqual({ raw: {}, s2Values: null, warning })
  })

  it('a scalar commodityPower (not the native array-of-objects shape) is rejected with a warning, not silently written', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ commodityPower: 1500 })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/commodityPower must be a non-empty array/)
  })

  it('an empty commodityPower array is rejected with a warning', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ commodityPower: [] })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/commodityPower must be a non-empty array/)
  })

  it('a commodityPower array with a malformed entry is rejected with a warning', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ commodityPower: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC' }] })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/commodityPower must be a non-empty array/)
  })

  it('defaults numeric zero to zero without a warning', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: 0 })
    expect(update?.raw).toMatchObject({ 'Ac/Power': 0 })
    expect(update?.warning).toBeUndefined()
  })

  it('an array (values shape) writes per-phase values directly, unsplit, and sums into Ac/Power', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: [11, 22, 33] })
    expect(update?.raw).toEqual({ 'Ac/L1/Power': 11, 'Ac/L2/Power': 22, 'Ac/L3/Power': 33, 'Ac/Power': 66 })
  })

  it('sends exactly one S2 commodity even when the array populated all three per-phase properties', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    cache.start()
    const update = cache.update({ values: [11, 22, 33] })
    expect(update?.s2Values).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 66 }])
  })

  it('an array of the wrong length is rejected with a warning', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: [1, 2] })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/exactly 3 numbers/)
  })

  it('a single-element array is rejected with a warning', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ values: [1] })
    expect(update?.raw).toEqual({})
    expect(update?.warning).toMatch(/exactly 3 numbers/)
  })
})

describe('PowerMeasurementCache - S2 relay while active', () => {
  it('emits the cached snapshot on start()', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    cache.update({ 'Ac/Power': 42 })
    expect(cache.start()).toEqual([{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', value: 42 }])
  })

  it('s2Values is null while inactive', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    const update = cache.update({ 'Ac/Power': 42 })
    expect(update?.s2Values).toBeNull()
  })

  it('stop() reverts to null s2Values on later updates', () => {
    const cache = new PowerMeasurementCache('3_PHASE_SYMMETRIC', 3)
    cache.start()
    cache.stop()
    const update = cache.update({ 'Ac/Power': 42 })
    expect(update?.s2Values).toBeNull()
  })
})
