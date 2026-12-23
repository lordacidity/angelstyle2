// POST /api/ballpark { name }: opens a room and puts you in it as host.
import type { NextRequest } from 'next/server';
import { create } from '@/lib/ballpark/store';
import { answer } from '@/lib/ballpark/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  return answer(() => create(body?.name));
}
