import { forwardToAgent } from '@/lib/agent-proxy';

export const dynamic = 'force-dynamic';

export function POST(request: Request): Promise<Response> {
  return forwardToAgent(request, '/api/agent/stream');
}
