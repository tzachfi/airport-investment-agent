import { forwardToAgent } from '@/lib/agent-proxy';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  return forwardToAgent(request, `/api/sessions/${encodeURIComponent(id)}`);
}
