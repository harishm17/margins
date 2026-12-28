import { expect, test } from './helpers/page-loads'

test('is on every port', () => expect(1).toBe(1))
if (!process.env.E2E_WEB_PORT) test('is on no stack', () => expect(1).toBe(1))
for (const port of ['3000', '3001']) {
  if (process.env.E2E_WEB_PORT === port) test(`is only on port ${port}`, () => expect(1).toBe(1))
}
