// Reading API responses. The server answers errors as application/problem+json
// (RFC 9457), which is JSON under another name, and an error can also come
// from something in front of the server as plain text or HTML. Neither may
// make the console throw while it is reading the body.

function isJsonType(type: string): boolean {
  return /^application\/(?:[\w.+-]+\+)?json\b/i.test(type.trim());
}

/** True for application/json and for any +json type, such as application/problem+json. */
export function isJsonResponse(res: Pick<Response, 'headers'>): boolean {
  return isJsonType(res.headers.get('content-type') ?? '');
}

/**
 * The JSON body of a response, or an empty object when the body is not JSON.
 * A response that names a type other than JSON (an HTML error page from a
 * proxy, say) is not parsed; one that names no type is tried as JSON.
 */
export async function readJson(res: Response): Promise<any> {
  const type = res.headers?.get?.('content-type') ?? '';
  if (type && !isJsonType(type)) return {};
  try {
    return await res.json();
  } catch {
    return {};
  }
}

/** The message to show for a failed request: the older `error` field, then the problem `detail`, then the fallback. */
export function errorMessage(body: unknown, fallback: string): string {
  const fields = (body && typeof body === 'object' ? body : {}) as { error?: unknown; detail?: unknown };
  for (const value of [fields.error, fields.detail]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return fallback;
}
