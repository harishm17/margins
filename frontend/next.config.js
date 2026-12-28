/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  // The repository root has a lockfile of its own (for Railway's config), and Next would take that folder as the app's.
  turbopack: { root: __dirname },
  poweredByHeader: false,
  // The analytics proxy under /m receives POSTs to paths with a trailing slash (/m/i/v0/e/) that must not be
  // redirected. src/proxy.ts redirects trailing slashes everywhere else, as Next did before.
  skipTrailingSlashRedirect: true,
  // The dev overlay badge sits on top of the sidebar account row.
  devIndicators: false,
  // The build type checks, except in CI's e2e jobs, which build the commit that the frontend job type checks.
  typescript: { ignoreBuildErrors: process.env.E2E_BUILD_WITHOUT_TYPES === '1' },
  experimental: {
    serverActions: {
      bodySizeLimit: '10mb',
    },
  },
  // Old URLs from before the course rebuild. `/exams/:examId` is not here: it needs the
  // course id, so src/app/exams/[examId] looks it up and redirects.
  async redirects() {
    const course = (source, destination, extra = {}) => ({
      source,
      destination,
      permanent: true,
      ...extra,
    })
    const tab = (value, path) =>
      course('/projects/:id', `/courses/:id/${path}`, {
        has: [{ type: 'query', key: 'tab', value }],
      })
    return [
      // www and the apex are one site: the apex is canonical.
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.studymargins.com' }],
        destination: 'https://studymargins.com/:path*',
        permanent: true,
      },
      // Sign-in is Google only: one page for new and returning students. The query (?next=) is kept.
      course('/signup', '/login'),
      course('/dashboard', '/home'),
      // Specific old pages first, then the generic prefix rule.
      tab('materials', 'materials'),
      tab('topics', 'topics'),
      tab('exams', 'exams'),
      tab('ask', 'ask'),
      course('/projects/:id/topics/review', '/courses/:id/topics?edit=1'),
      course('/projects/:id/upload', '/courses/:id/materials'),
      course('/projects/:id/generate-exam', '/courses/:id/exams/new'),
      course('/projects/:id/voice-sprint', '/courses/:id/review'),
      course('/projects/:id', '/courses/:id'),
      course('/projects/:id/:rest*', '/courses/:id/:rest*'),
    ]
  },
  // No CSP yet: the inline scripts (theme, early typing in src/config/early-typing.ts, sidebar, JSON-LD) would need nonces. Microphone stays allowed for voice practice.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), geolocation=(), payment=(), usb=(), browsing-topics=()' },
        ],
      },
      // Files in public/ have no hash in their name, and Next serves them with max-age=0. The landing page's pictures and the
      // icons change rarely: a browser keeps them a day, and shows its copy for a week more while it checks for a new one.
      ...['/screens/:file*', '/favicon.ico', '/icon-192.png', '/icon-512.png'].map((source) => ({
        source,
        headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }],
      })),
      // The visit counter runs on every page load: an hour, so a changed script still reaches everyone the same day.
      { source: '/hm.js', headers: [{ key: 'Cache-Control', value: 'public, max-age=3600, stale-while-revalidate=86400' }] },
    ]
  },
}

module.exports = nextConfig
