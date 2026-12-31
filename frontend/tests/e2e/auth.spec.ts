import { expect, test } from './helpers/page-loads'

// Sign-in is Google only. A test cannot finish a Google sign-in, so these check the terms link, the
// redirect to Google and which ways in there are; the Google decision logic has unit tests
// (src/lib/auth/google-link.test.ts). The stack runs with a made-up Google client
// (scripts/e2e-stack.sh) so the button is there, and with the local-only test sign-in.

test('the sign-in page links the terms', async ({ page }) => {
  await page.goto('/login')
  await expect(page.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms')
})

test('Google and the local test sign-in are the only ways in', async ({ request }) => {
  const providers = (await (await request.get('/api/auth/providers')).json()) as Record<string, unknown>
  expect(Object.keys(providers).sort()).toEqual(['google', 'test-login'])
})

test('Continue with Google goes to Google with this site as the callback', async ({ page, baseURL }) => {
  await page.goto('/login?next=%2Fhome')
  let googleUrl = ''
  await page.route('https://accounts.google.com/**', async (route) => {
    googleUrl = route.request().url()
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Google</p>' })
  })
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  await expect.poll(() => googleUrl).not.toBe('')
  const url = new URL(googleUrl)
  expect(url.pathname).toBe('/o/oauth2/v2/auth')
  expect(url.searchParams.get('client_id')).toMatch(/\.apps\.googleusercontent\.com$/)
  expect(url.searchParams.get('redirect_uri')).toBe(`${baseURL}/api/auth/callback/google`)
})
