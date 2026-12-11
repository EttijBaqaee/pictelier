export const usageCodeNameMaxUnits = 64

export function normalizeUsageCodeName(value: string) {
  return value.replace(/\s/gu, '')
}

export function isUsageCodeNameTooLong(value: string) {
  const units = Array.from(normalizeUsageCodeName(value)).reduce(
    (total, character) => total + ((character.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2),
    0,
  )
  return units > usageCodeNameMaxUnits
}
