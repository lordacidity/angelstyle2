'use client';

import dynamic from 'next/dynamic';

// Your seat in a game is kept in localStorage, so there is nothing to
// prerender: load it on the client only.
const BallparkGame = dynamic(() => import('./BallparkGame'), { ssr: false });

export default function BallparkClient() {
  return <BallparkGame />;
}
