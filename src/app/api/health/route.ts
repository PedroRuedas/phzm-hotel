import { buildHealth } from '@/server/health';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const { status, body } = await buildHealth();
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}
