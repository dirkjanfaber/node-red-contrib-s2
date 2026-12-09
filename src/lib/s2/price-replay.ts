import { MessageType, S2IncomingMessage } from './messages'
import { interpolate, nearestElement, OperationModeElement, PowerRange } from './frbc-controller'

type OperationMode = { id: string, abnormal_condition_only: boolean, power_ranges?: PowerRange[], elements?: OperationModeElement[] }
type Actuator = { id: string, operation_modes: OperationMode[] }

const MAX_TIMEOUT_MS = 2 ** 31 - 1

/** Instruction fields, as S2CemSimulator.handleCommand takes them. */
export type PriceInstruction = { actuatorId?: string, operationModeId: string, operationModeFactor: number }

/**
 * Replays a price profile, an array of { start, price } in order of start. At the start of each
 * entry, sped up by speed, it calls onPrice with whether the price is below the profile's average.
 * The replay starts at the first entry, whatever its time. Returns a function that stops it.
 */
export function replayPrices (profile: unknown, speed: number, onPrice: (cheap: boolean) => void): () => void {
  if (!(speed > 0 && isFinite(speed))) throw new Error(`Speed must be a number above 0, got ${speed}`)
  if (!Array.isArray(profile) || profile.length === 0) throw new Error('prices must be a non-empty array of { start, price }')
  // new Date(null) would be a valid time in 1970
  const starts = profile.map((entry) => typeof entry?.start === 'string' || typeof entry?.start === 'number' ? new Date(entry.start).getTime() : NaN)
  const prices: unknown[] = profile.map((entry) => entry?.price)
  if (starts.some((start, i) => isNaN(start) || start < starts[i - 1])) throw new Error('prices: each start must be a time, in order')
  if (prices.some((price) => typeof price !== 'number' || !isFinite(price))) throw new Error('prices: each price must be a number')
  // A longer timeout fires at once
  if ((starts[starts.length - 1] - starts[0]) / speed > MAX_TIMEOUT_MS) {
    throw new Error(`prices: at speed ${speed} the replay would take longer than ${Math.floor(MAX_TIMEOUT_MS / 86400000)} days; raise the speed`)
  }

  // The average rather than the median: it splits a two-level tariff whichever level has more hours
  const average = (prices as number[]).reduce((sum, price) => sum + price, 0) / prices.length
  // The sum rounds, so equal prices can come out just below their average; relative, for any unit
  const cheapBelow = average - 1e-9 * Math.abs(average)
  const timers = starts.map((start, i) => setTimeout(() => onPrice((prices[i] as number) < cheapBelow), (start - starts[0]) / speed))
  return () => timers.forEach(clearTimeout)
}

/**
 * The instructions that follow a price, from an OMBC or FRBC system description: the operation mode
 * and factor that consume the most electric power when cheap, and the least when expensive. FRBC
 * gets one instruction per actuator, for the element nearest to the last reported fill level.
 */
export function priceInstructions (systemDescription: S2IncomingMessage, fillLevel: number | undefined, cheap: boolean): PriceInstruction[] {
  if (systemDescription.message_type === MessageType.OMBC_SYSTEM_DESCRIPTION) {
    const modes = systemDescription.operation_modes as OperationMode[]
    return modeForPrice(modes, (mode) => mode.power_ranges as PowerRange[], cheap)
  }
  return (systemDescription.actuators as Actuator[]).flatMap((actuator) =>
    modeForPrice(modesAt(actuator.operation_modes, fillLevel, storageRange(systemDescription)), (mode) => elementAt(mode.elements as OperationModeElement[], fillLevel).power_ranges, cheap)
      .map((instruction) => ({ actuatorId: actuator.id, ...instruction })))
}

// Empty when every mode is for abnormal conditions only
function modeForPrice (modes: OperationMode[], powerRanges: (mode: OperationMode) => PowerRange[], cheap: boolean): PriceInstruction[] {
  const options = modes.filter((mode) => !mode.abnormal_condition_only).flatMap((mode) => [0, 1].map((factor) => ({
    mode,
    factor,
    power: electricPower(powerRanges(mode), factor)
  })))
  if (options.length === 0) return []
  const best = options.reduce((a, b) => (cheap ? b.power > a.power : b.power < a.power) ? b : a)
  return [{ operationModeId: best.mode.id, operationModeFactor: best.factor }]
}

// Positive is consumption. The phases add up, unless a 3_PHASE_SYMMETRIC range gives the power, as
// in s2-ombc; other commodities don't count.
function electricPower (ranges: PowerRange[], factor: number): number {
  const symmetric = ranges.filter((range) => range.commodity_quantity === 'ELECTRIC.POWER.3_PHASE_SYMMETRIC')
  return (symmetric.length > 0 ? symmetric : ranges.filter((range) => range.commodity_quantity.startsWith('ELECTRIC.')))
    .reduce((sum, range) => sum + interpolate(range, factor), 0)
}

function storageRange (systemDescription: S2IncomingMessage): { start_of_range: number, end_of_range: number } | undefined {
  return (systemDescription.storage as { fill_level_range?: { start_of_range: number, end_of_range: number } } | undefined)?.fill_level_range
}

// s2-frbc refuses a mode without an element for the fill level. Outside the storage's range, where
// no mode may have one, all modes, and the nearest element counts.
function modesAt (modes: OperationMode[], fillLevel: number | undefined, storage: { start_of_range: number, end_of_range: number } | undefined): OperationMode[] {
  if (fillLevel === undefined) return modes
  const covering = modes.filter((mode) => (mode.elements as OperationModeElement[]).some((e) =>
    fillLevel >= e.fill_level_range.start_of_range && fillLevel <= e.fill_level_range.end_of_range))
  const inStorage = storage !== undefined && fillLevel >= storage.start_of_range && fillLevel <= storage.end_of_range
  return covering.length > 0 || inStorage ? covering : modes
}

// The first element while the fill level is unknown
function elementAt (elements: OperationModeElement[], fillLevel: number | undefined): OperationModeElement {
  return fillLevel === undefined ? elements[0] : nearestElement(elements, fillLevel)
}
