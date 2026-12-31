// Hand-rolled FNV-1a, so sampling runs inside the workflow sandbox.

/** JSON with object keys sorted, `undefined` dropped and cycles cut. */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): string => {
    if (v === null) return 'null';
    switch (typeof v) {
      case 'string':
        return JSON.stringify(v);
      case 'number':
        return Number.isFinite(v) ? String(v) : 'null';
      case 'boolean':
        return v ? 'true' : 'false';
      case 'bigint':
        return JSON.stringify(v.toString());
      case 'undefined':
      case 'function':
      case 'symbol':
        return 'null';
      default:
        break;
    }
    if (typeof v !== 'object') return 'null';
    if (seen.has(v)) return '"[cycle]"';
    seen.add(v);
    try {
      if (Array.isArray(v)) return `[${v.map(walk).join(',')}]`;
      const entries = Object.entries(v as Record<string, unknown>)
        .filter(([, val]) => val !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, val]) => `${JSON.stringify(key)}:${walk(val)}`);
      return `{${entries.join(',')}}`;
    } finally {
      seen.delete(v);
    }
  };
  return walk(value);
}

/** As eight hex characters. */
export function fnv1a32(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function toolCallFingerprint(tool: string, args: unknown): string {
  return `${tool}:${fnv1a32(stableStringify(args))}`;
}
