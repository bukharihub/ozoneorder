import JSZip from 'jszip'
import { callRpc } from './api'

type Progress = { percent: number; message: string }
type OnProgress = (p: Progress) => void

const downloadBlob = (filename: string, blob: Blob) => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

const safeName = (value: string) => value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'company'

export async function exportMigrationPackage(options: {
  companyCode: string
  companyName?: string
  onProgress?: OnProgress
}) {
  const { companyCode, companyName, onProgress } = options
  const code = companyCode.trim().toUpperCase()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const base = `${safeName(code || 'ozone')}-migration-${stamp}`

  onProgress?.({ percent: 10, message: 'Requesting full SQL schema + data dump from Supabase (SUPER_ADMIN RPC)...' })
  const sql = await callRpc<string>('export_company_migration_sql', { p_company_code: code })
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('Migration SQL export returned no data')

  onProgress?.({ percent: 45, message: 'Loading prebuilt project source bundle...' })
  const res = await fetch('/migration-source.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`Source bundle not found (${res.status}). Run: npm run build:migration-source`)
  const bundle = (await res.json()) as { generatedAt?: string; files: Record<string, string> }

  onProgress?.({ percent: 70, message: 'Building ZIP package (SQL + source + config + deployment guide)...' })
  const zip = new JSZip()
  const root = zip.folder(base)
  if (!root) throw new Error('Could not create ZIP')

  root.file('database/full-migration.sql', sql)
  root.file('database/README.txt', [
    'OZONE ERP database migration export',
    `Company: ${code}${companyName ? ` (${companyName})` : ''}`,
    `Exported at: ${new Date().toISOString()}`,
    '',
    'How to restore:',
    '1. Create a new Supabase/Postgres project.',
    '2. Open Supabase SQL Editor and run database/full-migration.sql.',
    '3. This dump includes public schema objects (tables, functions, triggers, RLS/policies, grants) and current data rows.',
    '4. Review auth/storage/external-provider settings separately if you use them.',
  ].join('\n'))

  const source = root.folder('source')
  const files = Object.entries(bundle.files || {})
  for (const [path, content] of files) {
    source?.file(path, content)
  }

  root.file('EXPORT_MANIFEST.json', JSON.stringify({
    companyCode: code,
    companyName: companyName || '',
    exportedAt: new Date().toISOString(),
    sourceBundleGeneratedAt: bundle.generatedAt || null,
    includes: {
      sql: 'database/full-migration.sql',
      source: 'source/',
      deploymentGuide: 'source/DEPLOYMENT_MIGRATION_GUIDE.md',
      envTemplate: 'source/.env.example',
    },
  }, null, 2))

  onProgress?.({ percent: 90, message: 'Compressing ZIP...' })
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } }, (meta) => {
    const pct = 90 + Math.round((meta.percent || 0) * 0.09)
    onProgress?.({ percent: Math.min(99, pct), message: `Compressing ZIP... ${Math.round(meta.percent || 0)}%` })
  })

  downloadBlob(`${base}.zip`, blob)
  onProgress?.({ percent: 100, message: 'Migration package downloaded.' })
}
