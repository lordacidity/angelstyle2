// /api/ballpark/:code. GET is what the phones poll; POST joins ({ type: 'join',
// name }) or plays (any other type). The player's secret goes in x-player.
import type { NextRequest } from 'next/server';
import { GameError } from '@/lib/ballpark/engine';
import { isCode, joinRoom, look, play } from '@/lib/ballpark/store';
import { answer } from '@/lib/ballpark/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ code: string }> };

async function codeOf({ params }: Ctx) {
  const code = (await params).code.toUpperCase();
  if (!isCode(code)) throw new GameError('No game with that code.', 404);
  return code;
}

export async function GET(req: NextRequest, ctx: Ctx) {
  return answer(async () => look(await codeOf(ctx), req.headers.get('x-player') ?? ''));
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const body = await req.json().catch(() => null);
  return answer(async () => {
    const code = await codeOf(ctx);
    if (!body || typeof body !== 'object') throw new GameError('Bad request.');
    if (body.type === 'join') return joinRoom(code, body.name);
    return play(code, req.headers.get('x-player') ?? '', body);
  });
}
