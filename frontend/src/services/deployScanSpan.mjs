// Each block costs one public RPC read. Keep the supplemental deploy scan
// small alongside Express discovery. Pool and token directories stay paginated.
export function deployScanSpan(raw) {
  const value = Number(String(raw ?? '').trim());
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 50000) : 24;
}
