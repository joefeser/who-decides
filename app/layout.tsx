import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'who decides?',
  description: 'A Strands agent that works in the background and surfaces only when there is a real human decision.',
}

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('who-decides-theme');if(t==='light'||t==='dark'){document.documentElement.dataset.theme=t;}}catch(_){}})();`

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-[var(--surface-canvas)] text-[var(--text-primary)] antialiased">
        {children}
      </body>
    </html>
  )
}
