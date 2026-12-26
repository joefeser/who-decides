'use client'

import { useEffect, useState } from 'react'

type ThemeMode = 'dark' | 'light'

const THEME_STORAGE_KEY = 'who-decides-theme'

function readInitialTheme(): ThemeMode {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeMode>('dark')

  useEffect(() => {
    setTheme(readInitialTheme())
  }, [])

  function handleToggle() {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    document.documentElement.dataset.theme = next
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }

  const nextLabel = theme === 'dark' ? 'Light' : 'Dark'

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-label={`Switch to ${nextLabel.toLowerCase()} theme`}
      className="wd-btn-secondary inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-primary)]"
    >
      <span aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>
      <span>{nextLabel}</span>
    </button>
  )
}
