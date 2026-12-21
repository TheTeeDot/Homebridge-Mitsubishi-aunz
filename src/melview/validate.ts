/**
 * Checks on values that come from the Melview cloud before they are used in a
 * LAN URL, a request body, a command string or a file name. If Melview (or
 * anything pretending to be it) sends something odd, it is dropped rather
 * than trusted.
 */

/** A private, loopback-free IPv4 address: 10/8, 172.16/12, 192.168/16 or 169.254/16. */
export function isPrivateIPv4(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return false;
  }
  const [a, b, c, d] = value.split('.').map(Number);
  if ([a, b, c, d].some(n => n > 255)) {
    return false;
  }
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** The adapter key Melview returns for the LAN hop: base64 of a sensible size. */
export function isLocalKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 && /^[A-Za-z0-9+/=]+$/.test(value);
}

/** Unit and zone ids are numbers in practice; anything else could smuggle extra commands or path parts. */
export function isSafeId(value: unknown): boolean {
  return (typeof value === 'number' && Number.isInteger(value) && value >= 0) ||
    (typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value));
}

export function isZoneId(value: unknown): boolean {
  return (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1000) ||
    (typeof value === 'string' && /^\d{1,3}$/.test(value));
}

/**
 * HomeKit names must start and end with a letter or number and may only hold
 * letters, numbers, spaces and . , ' - (Homebridge 2 warns about others).
 */
export function homeKitName(value: unknown, fallback = 'Air conditioner'): string {
  const cleaned = String(value ?? '')
    .replace(/[^\p{L}\p{N} .,'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 40)
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return cleaned || fallback;
}

/** A model name for the accessory details. Melview's fields are usually strings, but never trust that. */
export function modelName(caps: { modelname?: unknown; unittype?: unknown; adaptortype?: unknown }): string {
  for (const v of [caps.modelname, caps.unittype, caps.adaptortype]) {
    if (typeof v === 'string' && v.trim()) {
      return v.trim().slice(0, 64);
    }
  }
  return 'Air conditioner';
}

/** Text from the cloud made safe for one log line: no control characters, bounded length. */
export function logText(value: unknown, max = 60): string {
  // eslint-disable-next-line no-control-regex
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
