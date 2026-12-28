import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import config from '../../../playwright.config'

// Playwright loads every file it matches, and node:test files run as they are loaded: a workflow harness test that
// changes process.env then changes it for the e2e workers started after it, and
// their hold gates land where the stack never looks.
describe('the Playwright run', () => {
  it('loads the e2e specs only, never the workflow tests', () => {
    const root = path.resolve(__dirname, '../../..')
    assert.equal(path.resolve(root, config.testDir ?? '.'), path.join(root, 'tests', 'e2e'))
  })
})

