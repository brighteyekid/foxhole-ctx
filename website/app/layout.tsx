import type { Metadata, Viewport } from 'next';
import { Funnel_Display, Funnel_Sans, Geist_Mono } from 'next/font/google';
import Image from 'next/image';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { site } from '@/lib/site';
import '../../assets/theme.css';
import './globals.css';
import logo from './icon.svg';

const display = Funnel_Display({ subsets: ['latin'], variable: '--font-display' });
const sans = Funnel_Sans({ subsets: ['latin'], variable: '--font-sans' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-mono' });

export const metadata: Metadata = {
  metadataBase: new URL(site.url),
  title: { default: site.title, template: '%s | foxhole-ctx' },
  description: site.description,
  openGraph: { type: 'website', siteName: 'foxhole-ctx' },
  twitter: { card: 'summary_large_image' },
};

export const viewport: Viewport = {
  colorScheme: 'light dark',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f3f6f4' },
    { media: '(prefers-color-scheme: dark)', color: '#131916' },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${sans.variable} ${mono.variable}`}>
      <body>
        <a className="skip-link" href="#content">
          Skip to content
        </a>
        <header className="site-header">
          <Link className="brand" href="/">
            <Image src={logo} alt="" width={28} height={28} unoptimized />
            foxhole-ctx
          </Link>
          <nav aria-label="Main">
            <Link href="/docs/getting-started">Docs</Link>
            <Link href="/docs/security">Security</Link>
            <a href={site.repo}>GitHub</a>
          </nav>
        </header>
        {children}
        <footer className="site-footer">
          <p>
            MIT licensed. Made by <a href="https://github.com/brighteyekid">Chandra Bhayal</a>.
          </p>
          <nav aria-label="Project">
            <a href={`${site.repo}/blob/main/CHANGELOG.md`}>Changelog</a>
            <a href={`${site.repo}/issues`}>Issues</a>
            <a href={`${site.repo}/security/policy`}>Report a vulnerability</a>
          </nav>
        </footer>
      </body>
    </html>
  );
}
