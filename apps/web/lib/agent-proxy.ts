/**
 * Forwards a request to the agent server and passes the response, including SSE, straight through.
 * Keeps the browser on one origin, so the server needs no CORS setup.
 */
export async function forwardToAgent(request: Request, path: string): Promise<Response> {
  // Read per request, so one build can be pointed at any agent server.
  const agentUrl = process.env.AGENT_URL || 'http://localhost:3000';

  let upstream: Response;
  try {
    upstream = await fetch(new URL(path, agentUrl), {
      method: request.method,
      ...(request.method === 'POST' && {
        headers: { 'Content-Type': 'application/json' },
        body: await request.text(),
      }),
      cache: 'no-store',
      // When the browser disconnects, the server must see it and stop the run.
      signal: request.signal,
    });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error('Agent server unreachable', error);
    return Response.json({ error: 'The agent server is unreachable.' }, { status: 502 });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
      // no-transform also stops Next.js from compressing, and so buffering, the stream.
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
