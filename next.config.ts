import type { NextConfig } from 'next'

// `OZONE_EXPORT=1` is set by the Electron build pipeline so the desktop
// installer can bundle a fully static copy of the UI and run without any
// network connection at startup. Vercel keeps using the default server build.
const isStaticExport = process.env.OZONE_EXPORT === '1'

const nextConfig: NextConfig = {
  ...(isStaticExport ? { output: 'export' as const } : {}),
  trailingSlash: true,
  images: {
    unoptimized: true,
  },
}

export default nextConfig
