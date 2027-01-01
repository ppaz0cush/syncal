export class BodyTooLarge extends Error {
  constructor() {
    super('The request is too large');
  }
}

export async function readBody(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

/**
 * Apps that run in a browser are on other origins. That is safe here, and only here: these endpoints ignore the cookie
 * of the web app and accept nothing but tokens.
 */
export function allowOtherOrigins(request: Request, response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version');
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    const asked = request.headers.get('Access-Control-Request-Headers') ?? '';
    headers.set(
      'Access-Control-Allow-Headers',
      /^[\w\-, ]{1,1000}$/.test(asked)
        ? asked
        : 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    );
    headers.set('Access-Control-Max-Age', '86400');
  }
  return new Response(response.body, { status: response.status, headers });
}
