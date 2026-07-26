import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Trade Co-Pilot',
  description: 'Recommendation-only intraday co-pilot. It never places trades.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-ink-950 text-ink-50 antialiased">{children}</body>
    </html>
  );
}
