// Which Playwright spec files each stack runs, and what came of them (scripts/e2e-ci.sh calls this).
//
//   node scripts/e2e-lanes.mjs plan <tests.json> <n> <stacks>              print stack n's spec files, for --test-list
//   node scripts/e2e-lanes.mjs report <tests.json> <specs> <results.json>  check that they ran, and list the flaky tests
//
// tests.json is Playwright's own list of every test (`playwright test --list --reporter=json`), so a spec counts wherever
// it is under tests/e2e and whatever Playwright's testMatch accepts. File names are relative to that folder.
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LINES_PER_SECOND = 15
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean)

/** Every test in a report, with its file, its line and its full title. */
function testsIn(report) {
  const found = []
  const walk = (suite, file, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        found.push({ ...test, id: `${spec.id} ${test.projectName}`, file, line: spec.line, title: [...titles, spec.title].join(' › ') })
      }
    }
    for (const inner of suite.suites ?? []) walk(inner, file, [...titles, inner.title])
  }
  for (const suite of report.suites) walk(suite, suite.file, [])
  return found
}

/** The spec files of each stack: the longest file first, each to the stack with the least to do so far. */
function lanes(report, stacks) {
  const timed = new Map()
  for (const line of lines(new URL('e2e-seconds.txt', import.meta.url))) {
    const [seconds, file] = line.split(' ')
    timed.set(file, Number(seconds))
  }
  const files = report.suites.map(({ file }) => ({
    file,
    seconds: timed.get(file) ?? lines(join(report.config.rootDir, file)).length / LINES_PER_SECOND,
  }))
  files.sort((a, b) => b.seconds - a.seconds || (a.file < b.file ? -1 : 1))
  const all = Array.from({ length: stacks }, () => ({ load: 0, files: [] }))
  for (const { file, seconds } of files) {
    const least = all.reduce((best, lane) => (lane.load < best.load ? lane : best))
    least.load += seconds
    least.files.push(file)
  }
  return all.map((lane) => lane.files)
}

function plan(testsFile, n, stacks) {
  const report = read(testsFile)
  if (report.errors.length > 0) throw new Error(`Playwright could not list the tests: ${report.errors[0].message}`)
  const all = lanes(report, stacks)
  const placed = all.flat()
  for (const file of new Set([...placed, ...testsIn(report).map((test) => test.file)])) {
    const times = placed.filter((other) => other === file).length
    if (times !== 1) throw new Error(`${file} is ${times} times in the ${stacks} lists, not once`)
  }
  if (!all[n - 1]?.length) throw new Error(`no spec files for stack ${n} of ${stacks}`)
  console.log(all[n - 1].join('\n'))
}

const withoutColour = (text) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')

/** Fails unless the stack ran every test of its files once and no other. A test that passed only on a retry is a warning. */
function report(testsFile, specsFile, resultsFile) {
  const specs = new Set(lines(specsFile))
  const expected = new Map()
  for (const test of testsIn(read(testsFile))) if (specs.has(test.file)) expected.set(test.id, test)
  const ran = testsIn(read(resultsFile))
  const times = new Map()
  for (const test of ran) times.set(test.id, (times.get(test.id) ?? 0) + 1)

  const name = (test) => `${test.file}:${test.line} › ${test.title}`
  const missing = [...expected.values()].filter((test) => !times.has(test.id))
  const extra = ran.filter((test) => !expected.has(test.id) || times.get(test.id) > 1)
  if (missing.length > 0) console.log(`::error::${missing.length} of ${expected.size} tests were not run, the first: ${name(missing[0])}`)
  if (extra.length > 0) console.log(`::error::${extra.length} tests were run twice or belong to another stack, the first: ${name(extra[0])}`)
  if (missing.length + extra.length > 0) process.exitCode = 1
  else console.log(`every test of the stack's ${specs.size} spec files was run: ${expected.size}`)

  const flaky = ran
    .filter((test) => test.status === 'flaky')
    .map((test) => {
      const error = test.results.find((result) => result.error)?.error.message ?? ''
      return { ...test, attempts: test.results.length, reason: withoutColour(error).split('\n')[0].slice(0, 200) }
    })
  if (flaky.length === 0) return
  for (const test of flaky) {
    // A workflow command reads % as the start of an escape.
    const text = `${test.title} (attempt ${test.attempts}). First failure: ${test.reason}`.replaceAll('%', '%25')
    console.log(`::warning file=frontend/tests/e2e/${test.file},line=${test.line},title=Passed only on a retry::${text}`)
  }
  if (!process.env.GITHUB_STEP_SUMMARY) return
  const cell = (text) => text.replace(/[\\|`<*_]/g, '\\$&')
  const rows = flaky.map((test) => `| ${cell(name(test))} | ${test.attempts} | ${cell(test.reason)} |\n`)
  const head = `\n### Passed only on a retry: ${flaky.length}\n\n| Test | Attempts | First failure |\n|---|---:|---|\n`
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, head + rows.join(''))
}

const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'plan') plan(args[0], Number(args[1]), Number(args[2]))
  else if (command === 'report') report(args[0], args[1], args[2])
  else throw new Error('usage: e2e-lanes.mjs plan <tests.json> <n> <stacks> | report <tests.json> <specs> <results.json>')
} catch (error) {
  // On stderr, because plan's output is the list.
  console.error(`::error::${error.message}`)
  process.exitCode = 1
}
