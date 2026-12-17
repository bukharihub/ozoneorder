import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const outPath = path.join(root, 'public', 'migration-source.json')

const EXCLUDED_DIRS = new Set([
  '.git',
  '.next',
  '.vercel',
  'node_modules',
  'dist',
  'dist-electron',
  'out',
  'build',
  'coverage',
  'OpenCode-Unlimited',
])

const EXCLUDED_FILES = new Set([
  'package-lock.json',
  'bun.lock',
  'session-ses_da01.md',
  'tsconfig.tsbuildinfo',
])

const EXCLUDED_PREFIXES = [
  '.env',
]

const EXCLUDED_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.exe', '.dll', '.pdb',
])

const INCLUDED_ROOT_FILES = new Set([
  '.env.example',
  '.gitignore',
  '.npmrc',
  '.vercelignore',
  'AGENTS.md',
  'DEPLOYMENT_MIGRATION_GUIDE.md',
  'README.md',
  'main.js',
  'metadata.json',
  'next-env.d.ts',
  'next.config.ts',
  'package.json',
  'postcss.config.mjs',
  'server.ts',
  'tsconfig.json',
  'vercel.json',
])

const INCLUDED_DIRS = new Set([
  'app',
  'api',
  'components',
  'docs',
  'electron',
  'lib',
  'public',
  'scripts',
  'supabase',
])

const shouldIncludeFile = (rel) => {
  const normalized = rel.replace(/\\/g, '/')
  const base = path.posix.basename(normalized)
  const ext = path.posix.extname(base).toLowerCase()

  if (EXCLUDED_FILES.has(base)) return false
  if (EXCLUDED_PREFIXES.some((p) => base === p || base.startsWith(p + '.'))) {
    return base === '.env.example'
  }
  if (EXCLUDED_EXT.has(ext)) {
    // allow small web manifest/icon-like assets only if under public and not huge binaries except images excluded
    return false
  }
  if (base === 'migration-source.json') return false

  const top = normalized.split('/')[0]
  if (INCLUDED_DIRS.has(top)) return true
  if (!normalized.includes('/')) return INCLUDED_ROOT_FILES.has(base)
  return false
}

const walk = (dir, relBase = '') => {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    const rel = path.posix.join(relBase, entry.name)
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      files.push(...walk(abs, rel))
    } else if (entry.isFile()) {
      if (shouldIncludeFile(rel)) files.push({ abs, rel })
    }
  }
  return files
}

const files = walk(root)
  .sort((a, b) => a.rel.localeCompare(b.rel))

const out = {
  generatedAt: new Date().toISOString(),
  note: 'Prebuilt source bundle for in-app migration ZIP. Secrets (.env*) are excluded; use .env.example.',
  files: {},
}

for (const file of files) {
  const buf = fs.readFileSync(file.abs)
  // skip very large accidental binaries
  if (buf.length > 2 * 1024 * 1024) continue
  // text-only guard
  const text = buf.toString('utf8')
  // avoid embedding binary garbage
  if (text.includes('\u0000')) continue
  out.files[file.rel] = text
}

fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(out))
console.log(`Wrote ${Object.keys(out.files).length} files to ${path.relative(root, outPath)}`)
