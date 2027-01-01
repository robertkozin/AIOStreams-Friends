import { z } from 'zod';

export function ok(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text:
          typeof data === 'string'
            ? data
            : JSON.stringify(
                data,
                (_k, v) =>
                  v === Infinity
                    ? 'Infinity'
                    : v === -Infinity
                      ? '-Infinity'
                      : v,
                1
              ),
      },
    ],
  };
}

/** Lets a call name a config other than the default one. */
export const credsShape = {
  uuid: z
    .string()
    .optional()
    .describe('Config UUID; defaults to MCP_CONFIG_UUID'),
  password: z
    .string()
    .optional()
    .describe('Config password; defaults to MCP_CONFIG_PASSWORD'),
};

const SECRET_KEY =
  /(api[-_]?key|apikey|accesskey|token|password|secret|cookie|credential|auth|pin)$/i;

/** Long opaque path segments and query values in URLs, which carry keys. */
function maskUrl(v: string): string {
  if (!/^https?:\/\//i.test(v)) return v;
  return v
    .replace(/\/\/[^/@\s]+@/, '//•••@')
    .replace(/([/=])[A-Za-z0-9_%+.~-]{24,}/g, '$1•••');
}

/**
 * A copy with values under secret-looking keys, and keys inside URLs, masked.
 * `key` names the value itself, for a value read straight from a path.
 */
export function secretsRedacted(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    return SECRET_KEY.test(key) && value
      ? `•••(${value.length})`
      : maskUrl(value);
  }
  if (Array.isArray(value)) return value.map((v) => secretsRedacted(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, secretsRedacted(v, k)])
    );
  }
  return value;
}
