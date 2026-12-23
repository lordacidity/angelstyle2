// Ballpark's API. It has no route of its own: Vercel's Hobby plan allows 12
// serverless functions per deployment and this site is at the limit, so
// /api/sloan/ask (already public) hands over any request carrying ?ballpark.
//
//   POST ?ballpark        { name, canFollow }                opens a room
//   POST ?ballpark=CODE   { type: 'join', name, canFollow }  joins it
//   POST ?ballpark=CODE   any other type                     plays
//   GET  ?ballpark=CODE                                      what phones poll
//
// The player's secret goes in the x-player header.

import { NextResponse, type NextRequest } from 'next/server';
import { GameError } from './engine';
import { create, isCode, joinRoom, look, play } from './store';

export const isBallpark = (req: NextRequest) => req.nextUrl.searchParams.has('ballpark');

async function run(req: NextRequest): Promise<unknown> {
  const code = (req.nextUrl.searchParams.get('ballpark') ?? '').toUpperCase();
  const token = req.headers.get('x-player') ?? '';
  const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
  if (req.method === 'POST' && !code) return create(body?.name, body?.canFollow);
  if (!isCode(code)) throw new GameError('No game with that code.', 404);
  if (req.method === 'GET') return look(code, token);
  if (!body || typeof body !== 'object') throw new GameError('Bad request.');
  if (body.type === 'join') return joinRoom(code, body.name, body.canFollow);
  return play(code, token, body);
}

export async function ballpark(req: NextRequest) {
  try {
    return NextResponse.json(await run(req), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof GameError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error('[ballpark]', err);
    return NextResponse.json({ error: 'The game server is not answering. Try again.' }, { status: 500 });
  }
}
