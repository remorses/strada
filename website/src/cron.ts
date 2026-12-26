// Evaluates whether a UTC Date matches a standard 5-field cron expression.
// Fields: minute hour day-of-month month day-of-week
// Supports: * (any), */N (step), N-M (range), N,M (list), and combinations.
// Day-of-week: 0 and 7 are both Sunday (standard cron convention).
//
// DOM/DOW OR semantics: when both day-of-month and day-of-week are
// restricted (not *), standard cron matches if EITHER field matches.
// When only one is restricted, it's a simple AND with the other fields.

// Field definitions with min values for correct step baseline on 1-based fields.
// */2 on day-of-month should match 1,3,5... not 2,4,6... because DOM starts at 1.
const FIELD_MINS = [0, 0, 1, 1, 0] // minute, hour, dom, month, dow

export function cronMatches(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false

  const values = [
    date.getUTCMinutes(),
    date.getUTCHours(),
    date.getUTCDate(),
    date.getUTCMonth() + 1,
    date.getUTCDay(),
  ]

  const minute = fieldMatches(parts[0]!, values[0]!, FIELD_MINS[0]!)
  const hour = fieldMatches(parts[1]!, values[1]!, FIELD_MINS[1]!)
  const dom = fieldMatches(parts[2]!, values[2]!, FIELD_MINS[2]!)
  const month = fieldMatches(parts[3]!, values[3]!, FIELD_MINS[3]!)
  const dowValue = values[4]!
  const dow = fieldMatches(parts[4]!, dowValue, FIELD_MINS[4]!, true)

  // Standard cron: when both DOM and DOW are restricted (not *), match if EITHER is true.
  // When only one is restricted, match both normally (AND).
  const domRestricted = parts[2] !== '*'
  const dowRestricted = parts[4] !== '*'
  const dayMatch = (domRestricted && dowRestricted) ? (dom || dow) : (dom && dow)

  return minute && hour && dayMatch && month
}

function fieldMatches(field: string, value: number, fieldMin: number, isDow = false): boolean {
  if (field === '*') return true

  return field.split(',').some((part) => {
    const [rangePart, stepStr] = part.split('/')
    const step = stepStr ? parseInt(stepStr, 10) : 1
    if (isNaN(step) || step < 1) return false

    if (rangePart === '*') {
      return (value - fieldMin) % step === 0
    }

    if (rangePart!.includes('-')) {
      const [startStr, endStr] = rangePart!.split('-')
      let start = parseInt(startStr!, 10)
      let end = parseInt(endStr!, 10)
      if (isNaN(start) || isNaN(end)) return false
      // Normalize DOW 7 → 0 in range bounds
      if (isDow) { start = start === 7 ? 0 : start; end = end === 7 ? 0 : end }
      if (value < start || value > end) return false
      return (value - start) % step === 0
    }

    let exact = parseInt(rangePart!, 10)
    if (isNaN(exact)) return false
    // Normalize DOW 7 → 0 for exact match
    if (isDow && exact === 7) exact = 0
    return exact === value
  })
}

/** Validate that a string is a well-formed 5-field cron expression with in-bounds values. */
export function isValidCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false

  const bounds = [
    { min: 0, max: 59 }, // minute
    { min: 0, max: 23 }, // hour
    { min: 1, max: 31 }, // day-of-month
    { min: 1, max: 12 }, // month
    { min: 0, max: 7 },  // day-of-week (0 and 7 are both Sunday)
  ]

  return parts.every((field, i) => {
    if (!/^[0-9*\/,\-]+$/.test(field)) return false
    if (field === '*') return true
    const { min, max } = bounds[i]!
    return field.split(',').every((part) => {
      const [rangePart, stepStr] = part.split('/')
      if (stepStr != null) {
        const step = parseInt(stepStr, 10)
        if (isNaN(step) || step < 1) return false
      }
      if (rangePart === '*') return true
      if (rangePart!.includes('-')) {
        const [s, e] = rangePart!.split('-')
        const start = parseInt(s!, 10)
        const end = parseInt(e!, 10)
        return !isNaN(start) && !isNaN(end) && start >= min && end <= max && start <= end
      }
      const value = parseInt(rangePart!, 10)
      return !isNaN(value) && value >= min && value <= max
    })
  })
}
