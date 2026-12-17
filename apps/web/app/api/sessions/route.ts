import { forwardToAgent } from '@/lib/agent-proxy';

export const dynamic = 'force-dynamic';

export function GET(request: Request): Promise<Response> {
  return forwardToAgent(request, '/api/sessions');
}
