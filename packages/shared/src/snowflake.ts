/** @internal */
export const CHATHOUSE_EPOCH_MS = 1_704_067_200_000n;

export function isValidSnowflake(id: string | null | undefined): id is string {
  if (!id) return false;
  return /^[1-9]\d{0,18}$/.test(id);
}

export function parseSnowflake(id: string): bigint {
  return BigInt(id);
}

export function compareSnowflakeAsc(a: string, b: string): number {
  const left = BigInt(a);
  const right = BigInt(b);
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareSnowflakeDesc(a: string, b: string): number {
  return compareSnowflakeAsc(b, a);
}

export function maxSnowflake(
  a?: string | null,
  b?: string | null,
): string | undefined {
  if (a && b) {
    return compareSnowflakeAsc(a, b) >= 0 ? a : b;
  }
  return a ?? b ?? undefined;
}

/** Extracts the embedded timestamp (epoch ms) from an ordered 64-bit resource ID. @internal */
export function snowflakeToTimestampMs(id: string): number {
  const value = BigInt(id);
  return Number((value >> 22n) + CHATHOUSE_EPOCH_MS);
}
