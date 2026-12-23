import type { Metadata, Viewport } from 'next';
import BallparkClient from './BallparkClient';
import './ballpark.css';

// angelstyle.com/ballpark: a party guessing game, one phone each. Standalone
// (no sidebar) and public (no site password, see src/middleware.ts), like /sud.
// Unlike /sud it is multiplayer, so it needs a connection: rooms live in
// Supabase storage behind /api/sloan/ask?ballpark (rules in src/lib/ballpark/engine.ts).

export const metadata: Metadata = {
  title: 'Ballpark',
  description: 'Give a clue, guess everyone else\'s. Play with friends, one phone each.',
  manifest: '/ballpark/manifest.webmanifest',
  icons: { icon: '/ballpark/icon-192.png', apple: '/ballpark/icon-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Ballpark' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fafafa' },
    { media: '(prefers-color-scheme: dark)', color: '#121214' },
  ],
};

export default function Page() {
  return <BallparkClient />;
}
