import { NextResponse } from 'next/server';
import { GameError } from './engine';

export async function answer(run: () => Promise<unknown>) {
  try {
    return NextResponse.json(await run(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    if (err instanceof GameError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error('[ballpark]', err);
    return NextResponse.json({ error: 'The game server is not answering. Try again.' }, { status: 500 });
  }
}
