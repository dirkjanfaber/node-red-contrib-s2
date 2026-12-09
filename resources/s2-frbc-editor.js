/* global $, RED */

// Editor helpers for s2-frbc-config: the example configuration a new node starts with, and the
// save-time validation call (served by s2-frbc-config/index.ts - the generated schema validators
// can't run in the browser). And for s2-resource's FRBC section: the system description its
// Friendly form stands for.

window.__s2FrbcEditor = window.__s2FrbcEditor || (function () {
  // A heat pump heating a buffer tank, fill level in % of the tank's usable heat. Fill rates and
  // leakage are in fill-level units (%) per second, as S2 defines them. Minimum on/off timers keep
  // the CEM from cycling the compressor faster than every 5 minutes. All ids are UUIDs: the S2
  // schema allows any 2-64 character id, but CEMs built on s2python or the s2energy Rust crate
  // (e.g. the Rust EMS) reject anything else - diagnostic_label carries the readable name.
  const EXAMPLE_SYSTEM_DESCRIPTION = {
    actuators: [{
      id: '5f0c3a62-8d1e-4b7a-9c35-2e6f1a7b8c90',
      diagnostic_label: 'Heat pump',
      supported_commodities: ['ELECTRICITY'],
      operation_modes: [{
        id: 'a3d2e1f0-6b5c-4d7e-8f91-0a1b2c3d4e5f',
        diagnostic_label: 'Off',
        abnormal_condition_only: false,
        elements: [{
          fill_level_range: { start_of_range: 0, end_of_range: 100 },
          fill_rate: { start_of_range: 0, end_of_range: 0 },
          power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 0, end_of_range: 0 }]
        }]
      }, {
        id: 'b4e3f2a1-7c6d-4e8f-9a02-1b2c3d4e5f60',
        diagnostic_label: 'Heating',
        abnormal_condition_only: false,
        elements: [{
          fill_level_range: { start_of_range: 0, end_of_range: 100 },
          fill_rate: { start_of_range: 0.001, end_of_range: 0.005 },
          power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: 500, end_of_range: 2000 }]
        }]
      }],
      transitions: [
        { id: 'c5f4a3b2-8d7e-4f90-ab13-2c3d4e5f6071', from: 'a3d2e1f0-6b5c-4d7e-8f91-0a1b2c3d4e5f', to: 'b4e3f2a1-7c6d-4e8f-9a02-1b2c3d4e5f60', start_timers: ['e7b6c5d4-af90-4b12-8d35-4e5f60718293'], blocking_timers: ['f8c7d6e5-b0a1-4c23-9e46-5f60718293a4'], abnormal_condition_only: false },
        { id: 'd6a5b4c3-9e8f-4a01-bc24-3d4e5f607182', from: 'b4e3f2a1-7c6d-4e8f-9a02-1b2c3d4e5f60', to: 'a3d2e1f0-6b5c-4d7e-8f91-0a1b2c3d4e5f', start_timers: ['f8c7d6e5-b0a1-4c23-9e46-5f60718293a4'], blocking_timers: ['e7b6c5d4-af90-4b12-8d35-4e5f60718293'], abnormal_condition_only: false }
      ],
      timers: [
        { id: 'e7b6c5d4-af90-4b12-8d35-4e5f60718293', diagnostic_label: 'Minimum on time', duration: 300000 },
        { id: 'f8c7d6e5-b0a1-4c23-9e46-5f60718293a4', diagnostic_label: 'Minimum off time', duration: 300000 }
      ]
    }],
    storage: {
      diagnostic_label: 'Buffer tank',
      fill_level_label: '%',
      provides_leakage_behaviour: true,
      provides_fill_level_target_profile: false,
      provides_usage_forecast: false,
      fill_level_range: { start_of_range: 0, end_of_range: 100 }
    }
  }

  const EXAMPLE_LEAKAGE_BEHAVIOUR = {
    elements: [{ fill_level_range: { start_of_range: 0, end_of_range: 100 }, leakage_rate: 0.002 }]
  }

  function exampleSystemDescription () {
    return JSON.stringify(EXAMPLE_SYSTEM_DESCRIPTION, null, 2)
  }

  function exampleLeakageBehaviour () {
    return JSON.stringify(EXAMPLE_LEAKAGE_BEHAVIOUR, null, 2)
  }

  function validateConfig (systemDescription, leakageBehaviour, callback) {
    $.ajax({
      url: (RED.settings.apiRootUrl || '') + 's2/validate-frbc-config',
      type: 'POST',
      contentType: 'application/json',
      data: JSON.stringify({ systemDescription: systemDescription, leakageBehaviour: leakageBehaviour })
    }).done(function (result) {
      callback(result)
    }).fail(function () {
      // Don't lock the user out of saving when the endpoint is unreachable; the runtime still
      // refuses an invalid configuration at deploy time.
      callback({ valid: true })
    })
  }

  // -- s2-resource's Friendly form --
  //
  // A form is { preset, actuatorId, unit, min, max, size, cop, minOn, minOff, modes }: one storage
  // with fill levels min-max in `unit`, and one actuator with per operation mode { id, label, from,
  // to } a power range in W. minOn/minOff are in minutes. A number not filled in is null.

  // What a preset fills in, what its `size` is, and the fill level units one watt adds per second
  // (no losses; water takes 4186 J per litre per °C). Power ranges are left open on purpose: they
  // depend on the device, and a wrong default makes the CEM plan wrong.
  const HEAT_OR_IDLE = [{ label: 'Heat', from: 0, to: null }, { label: 'Idle', from: 0, to: 0 }]
  const PRESETS = {
    battery: {
      actuator: 'Battery',
      storage: 'Battery',
      unit: '%',
      min: 0,
      max: 100,
      sizeLabel: 'Capacity',
      sizeUnit: 'kWh',
      perWatt: function (form) { return 1 / (form.size * 1000 * 36) },
      minOn: 0,
      minOff: 0,
      modes: [{ label: 'Charge', from: 0, to: null }, { label: 'Idle', from: 0, to: 0 }, { label: 'Discharge', from: null, to: 0 }]
    },
    boiler: {
      actuator: 'Heating element',
      storage: 'Hot water boiler',
      unit: '°C',
      min: 10,
      max: 80,
      sizeLabel: 'Volume',
      sizeUnit: 'litres',
      perWatt: function (form) { return 1 / (form.size * 4186) },
      minOn: 0,
      minOff: 0,
      modes: HEAT_OR_IDLE
    },
    heatpump: {
      actuator: 'Heat pump',
      storage: 'Buffer tank',
      unit: '°C',
      min: 20,
      max: 60,
      sizeLabel: 'Volume',
      sizeUnit: 'litres',
      perWatt: function (form) { return form.cop / (form.size * 4186) },
      // Keeps the CEM from cycling the compressor.
      minOn: 5,
      minOff: 5,
      modes: HEAT_OR_IDLE
    },
    custom: {
      actuator: 'Actuator',
      storage: 'Storage',
      unit: '',
      min: null,
      max: null,
      sizeLabel: 'Energy per unit',
      sizeUnit: 'Wh',
      perWatt: function (form) { return 1 / (form.size * 3600) },
      minOn: 0,
      minOff: 0,
      modes: []
    }
  }

  // The form a preset starts with, minus actuatorId. newId() makes the operation mode ids.
  function presetForm (name, newId) {
    const preset = PRESETS[name]
    return {
      preset: name,
      unit: preset.unit,
      min: preset.min,
      max: preset.max,
      size: null,
      cop: null,
      minOn: preset.minOn,
      minOff: preset.minOff,
      modes: preset.modes.map(function (mode) {
        return { id: newId(), label: mode.label, from: mode.from, to: mode.to }
      })
    }
  }

  function isNumber (value) {
    return typeof value === 'number' && isFinite(value)
  }

  // What still keeps a form from being a system description, in the form's own words. Empty when
  // nothing does.
  function formProblems (form) {
    const preset = PRESETS[form.preset]
    const problems = []
    if (!(isNumber(form.min) && isNumber(form.max) && form.min < form.max)) {
      problems.push('Fill level: enter a range that starts below its end')
    }
    if (!(isNumber(form.size) && form.size > 0)) problems.push(preset.sizeLabel + ': enter a value above 0')
    if (form.preset === 'heatpump' && !(isNumber(form.cop) && form.cop > 0)) problems.push('COP: enter a value above 0')
    if (form.modes.length === 0) problems.push('Add at least one operation mode')
    form.modes.forEach(function (mode) {
      const label = mode.label || 'Operation mode'
      if (!(isNumber(mode.from) && isNumber(mode.to))) problems.push(label + ': enter its power range')
      else if (mode.from > mode.to) problems.push(label + ': enter a power range that starts at or below its end')
    })
    if (form.minOn < 0) problems.push('Min. on time: enter 0 or more')
    if (form.minOff < 0) problems.push('Min. off time: enter 0 or more')
    return problems
  }

  // An id that differs from `id` in its last 12 digits only. Timer and transition ids are derived
  // from saved ids instead of generated, so they are the same on every save - a CEM may hold timer
  // statuses that refer to them - and still UUIDs. Unique because the saved ids are random.
  function derivedId (id, tail) {
    return id.slice(0, -12) + tail
  }

  // The FRBC system description a form stands for: the same form always gives the same one.
  function systemDescription (form) {
    const preset = PRESETS[form.preset]
    const perWatt = preset.perWatt(form)
    // Per second, so tiny: six significant digits keep the JSON readable and are far finer than
    // any device's power reading.
    function fillRate (watts) { return Number((watts * perWatt).toPrecision(6)) }
    const fillLevelRange = { start_of_range: form.min, end_of_range: form.max }

    const timers = []
    function timer (label, minutes, tail) {
      if (!(minutes > 0)) return null
      const id = derivedId(form.actuatorId, tail)
      timers.push({ id: id, diagnostic_label: label, duration: Math.round(minutes * 60000) })
      return id
    }
    const minOnTimer = timer('Minimum on time', form.minOn, '000000000001')
    const minOffTimer = timer('Minimum off time', form.minOff, '000000000002')
    function isOn (mode) {
      return mode.from !== 0 || mode.to !== 0
    }
    function timerOf (mode) {
      const id = isOn(mode) ? minOnTimer : minOffTimer
      return id ? [id] : []
    }

    // Every mode can switch to every other one. Only switching on or off is timed: it starts the
    // timer of the state it enters, and waits for the timer of the state it leaves.
    const transitions = []
    form.modes.forEach(function (from) {
      form.modes.forEach(function (to) {
        if (from === to) return
        const timed = isOn(from) !== isOn(to)
        transitions.push({
          id: derivedId(from.id, to.id.slice(-12)),
          from: from.id,
          to: to.id,
          start_timers: timed ? timerOf(to) : [],
          blocking_timers: timed ? timerOf(from) : [],
          abnormal_condition_only: false
        })
      })
    })

    return {
      actuators: [{
        id: form.actuatorId,
        diagnostic_label: preset.actuator,
        supported_commodities: ['ELECTRICITY'],
        operation_modes: form.modes.map(function (mode) {
          return {
            id: mode.id,
            diagnostic_label: mode.label,
            abnormal_condition_only: false,
            elements: [{
              fill_level_range: fillLevelRange,
              fill_rate: { start_of_range: fillRate(mode.from), end_of_range: fillRate(mode.to) },
              power_ranges: [{ commodity_quantity: 'ELECTRIC.POWER.3_PHASE_SYMMETRIC', start_of_range: mode.from, end_of_range: mode.to }]
            }]
          }
        }),
        transitions: transitions,
        timers: timers
      }],
      storage: {
        diagnostic_label: preset.storage,
        fill_level_label: form.unit,
        provides_leakage_behaviour: false,
        provides_fill_level_target_profile: false,
        provides_usage_forecast: false,
        fill_level_range: fillLevelRange
      }
    }
  }

  return {
    exampleSystemDescription: exampleSystemDescription,
    exampleLeakageBehaviour: exampleLeakageBehaviour,
    validateConfig: validateConfig,
    presets: PRESETS,
    presetForm: presetForm,
    formProblems: formProblems,
    systemDescription: systemDescription
  }
})()
