'use client'

import React from 'react'

/**
 * Root error boundary. Providing this explicitly avoids Next's generated
 * global-error page, which can fail to prerender when a stale/mismatched
 * React copy is resolved during `next build`.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, padding: 24, fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif', background: '#020617', color: '#e2e8f0' }}>
        <main style={{ maxWidth: 560, margin: '10vh auto', textAlign: 'center' }}>
          <h1 style={{ fontSize: 20, fontWeight: 700 }}>OZONE ERP</h1>
          <p style={{ marginTop: 8, fontSize: 13, color: '#94a3b8' }}>
            {error?.message || 'An unexpected error occurred. Please reload the application.'}
          </p>
          <button
            type="button"
            onClick={() => reset()}
            style={{ marginTop: 16, padding: '8px 16px', fontSize: 13, fontWeight: 600, color: '#020617', background: '#22d3ee', border: 0, borderRadius: 8, cursor: 'pointer' }}
          >
            Reload
          </button>
        </main>
      </body>
    </html>
  )
}
