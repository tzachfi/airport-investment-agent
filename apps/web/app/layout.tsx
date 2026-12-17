import type { Metadata } from 'next';
import { Lato, Newsreader, Spline_Sans_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

// Downloaded at build time and served by this app, so the browser makes no request to Google.
const body = Lato({ subsets: ['latin'], weight: ['400', '700'], variable: '--font-body' });
const headline = Newsreader({ subsets: ['latin'], variable: '--font-headline' });
const mono = Spline_Sans_Mono({ subsets: ['latin'], variable: '--font-mono' });

export const metadata: Metadata = {
  title: 'Runway Capital AI',
  description: 'Find US airports where renovation would be most profitable',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${body.variable} ${headline.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
