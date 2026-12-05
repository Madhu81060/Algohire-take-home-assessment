import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ParikshaHub — Saptagiri State Recruitment Board',
  description:
    'Resilient, event-driven state examination platform from application and centre allocation to admit cards, scoring, normalisation, and verified results.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-[#F8FBFF] text-slate-900">{children}</body>
    </html>
  );
}
