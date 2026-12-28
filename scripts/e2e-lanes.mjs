// Which Playwright spec files each stack runs, and whether every test was run (scripts/e2e-ci.sh calls this).
//
//   node scripts/e2e-lanes.mjs manifest <tests.json> <stacks>     print the manifest: every test, and each stack's files
//   node scripts/e2e-lanes.mjs files <manifest> <n> <stacks>      print stack n's spec files, for --test-list
//   node scripts/e2e-lanes.mjs lane <manifest> <n> <tests.json>   print which manifest stack n has and what it finds itself
//   node scripts/e2e-lanes.mjs verify <manifest> <folder>         check the results of all the stacks against the manifest
//
// tests.json is Playwright's own list of every test (`playwright test --list --reporter=json`), so a spec counts wherever
// it is under tests/e2e and whatever Playwright's testMatch accepts. File names are relative to that folder.
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const LINES_PER_SECOND = 15
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean)
const hashOf = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Every test in a Playwright report, with its file, its line and its full title. */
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

/** The tests of Playwright's list, by id and name only. */
function listed(report) {
  if (report.errors.length > 0) throw new Error(`Playwright could not list the tests: ${report.errors[0].message}`)
  return testsIn(report).map(({ id, file, line, title }) => ({ id, file, line, title }))
}

/** The spec files of each stack: the longest file first, each to the stack with the least to do so far. */
function split(report, stacks) {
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

function manifest(testsFile, stacks) {
  const report = read(testsFile)
  const tests = listed(report)
  const lanes = split(report, stacks)
  const placed = lanes.flat()
  for (const file of new Set([...placed, ...tests.map((test) => test.file)])) {
    const times = placed.filter((other) => other === file).length
    if (times !== 1) throw new Error(`${file} is ${times} times in the ${stacks} lists, not once`)
  }
  const empty = lanes.findIndex((files) => files.length === 0)
  if (empty >= 0) throw new Error(`no spec files for stack ${empty + 1} of ${stacks}`)
  console.log(JSON.stringify({ lanes, tests }, null, 1))
}

function files(manifestFile, n, stacks) {
  const { lanes } = read(manifestFile)
  if (lanes.length !== stacks) throw new Error(`the manifest is for ${lanes.length} stacks, not ${stacks}`)
  if (!lanes[n - 1]) throw new Error(`there is no stack ${n} of ${stacks}`)
  console.log(lanes[n - 1].join('\n'))
}

function lane(manifestFile, n, testsFile) {
  console.log(JSON.stringify({ lane: n, manifest: hashOf(manifestFile), listed: listed(read(testsFile)) }))
}

// A workflow command reads % as the start of an escape, and ends at the end of the line.
const escaped = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const withoutColour = (text) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
const firstLine = (text) => withoutColour(text).split('\n')[0].slice(0, 300)
const nameOf = (test) => `${test.file} › ${test.title}`

/** An error on the run. The tests it is about are named, the first ten of them. */
function fail(problem, tests = []) {
  process.exitCode = 1
  const names = tests.slice(0, 10).map((test) => `\n  ${test.file}:${test.line} › ${test.title}${test.why ? ` (${test.why})` : ''}`)
  if (tests.length > 10) names.push(`\n  and ${tests.length - 10} more`)
  console.log(`::error::${escaped(problem + names.join(''))}`)
}

/** Which tests may be skipped, with the reason. An entry for no test, or without a reason, is an error. */
function allowedSkips(tests) {
  const allowed = new Map(Object.entries(read(new URL('e2e-allowed-skips.json', import.meta.url))))
  const names = new Set(tests.map(nameOf))
  for (const [name, reason] of allowed) {
    if (!names.has(name)) fail(`e2e-allowed-skips.json names a test that does not exist: ${name}`)
    if (typeof reason !== 'string' || !reason.trim()) fail(`e2e-allowed-skips.json gives no reason for ${name}`)
  }
  return allowed
}

// Playwright says "flaky" for a test that failed and was skipped on the retry, so the last attempt has to be looked at.
const wasRun = (test) => test.status !== 'skipped' && ['passed', 'failed', 'timedOut'].includes(test.results.at(-1)?.status)

function whyNotRun(test) {
  const note = test.annotations.find(({ type }) => type === 'skip' || type === 'fixme')
  if (note) return `${note.type}: ${note.description ?? 'no reason given'}`
  return 'not started, or stopped: a test before it failed, or the time was over'
}

/**
 * Fails unless every test of the manifest was run by one stack, once, and passed. Skipped is not run, except for the
 * tests in e2e-allowed-skips.json. A test that passed only on a retry is a warning.
 */
function verify(manifestFile, folder) {
  const hash = hashOf(manifestFile)
  const { lanes, tests } = read(manifestFile)
  const known = new Set(tests.map((test) => test.id))
  const allowed = allowedSkips(tests)

  const reports = readdirSync(folder, { recursive: true })
    .filter((file) => /(^|\/)lane\.json$/.test(file))
    .map((file) => ({ ...read(join(folder, file)), results: join(folder, dirname(file), 'results.json') }))
    .sort((a, b) => a.lane - b.lane)
  for (let n = 1; n <= lanes.length; n++) {
    const times = reports.filter((report) => report.lane === n).length
    if (times !== 1) fail(`stack ${n} of ${lanes.length} sent ${times} reports, not one`)
  }

  // Each test, once for every time a stack has it in its results.
  const seen = new Map()
  for (const { lane, manifest: used, listed: found, results } of reports) {
    if (used !== hash) fail(`stack ${lane} used another manifest: ${used}, not ${hash}`)
    const ids = new Set(found.map((test) => test.id))
    const absent = tests.filter((test) => !ids.has(test.id))
    const unknown = found.filter((test) => !known.has(test.id))
    if (absent.length > 0) fail(`stack ${lane} does not find ${absent.length} tests of the manifest in its own environment:`, absent)
    if (unknown.length > 0) fail(`stack ${lane} finds ${unknown.length} tests that are not in the manifest:`, unknown)
    if (!existsSync(results)) {
      fail(`stack ${lane} has no results: Playwright did not finish`)
      continue
    }
    const report = read(results)
    for (const error of report.errors) fail(`stack ${lane}, outside a test: ${firstLine(error.message ?? String(error.value))}`)
    for (const test of testsIn(report)) seen.set(test.id, [...(seen.get(test.id) ?? []), { ...test, lane }])
  }

  const once = tests.filter((test) => seen.get(test.id)?.length === 1).map((test) => seen.get(test.id)[0])
  const run = once.filter(wasRun)
  const skipped = once.filter((test) => !wasRun(test)).map((test) => ({ ...test, why: `stack ${test.lane}, ${whyNotRun(test)}` }))
  const problems = {
    'are in the results of no stack': tests.filter((test) => !seen.has(test.id)),
    'were run more than once': tests.filter((test) => seen.get(test.id)?.length > 1),
    'were run but are not in the manifest': [...seen].filter(([id]) => !known.has(id)).map(([, [test]]) => test),
    'were skipped, not run': skipped.filter((test) => !allowed.has(nameOf(test))),
    failed: run.filter((test) => test.status === 'unexpected'),
  }
  for (const [what, which] of Object.entries(problems)) if (which.length > 0) fail(`${which.length} tests ${what}:`, which)
  for (const test of skipped) if (allowed.has(nameOf(test))) console.log(`allowed to be skipped: ${nameOf(test)}: ${allowed.get(nameOf(test))}`)
  const passed = run.filter((test) => test.status !== 'unexpected')
  console.log(`${passed.length} of the manifest's ${tests.length} tests were run and passed, on ${reports.length} stacks, manifest ${hash}`)
  warnOfRetries(passed.filter((test) => test.status === 'flaky'))
}

/** A warning on the run and a row in the job's summary for each test that passed only on a retry. */
function warnOfRetries(tests) {
  if (tests.length === 0) return
  const flaky = tests.map((test) => ({
    ...test,
    attempts: test.results.length,
    reason: firstLine(test.results.find((result) => result.error)?.error.message ?? ''),
  }))
  for (const test of flaky) {
    const text = `${test.title} (attempt ${test.attempts}). First failure: ${test.reason}`
    console.log(`::warning file=frontend/tests/e2e/${test.file},line=${test.line},title=Passed only on a retry::${escaped(text)}`)
  }
  if (!process.env.GITHUB_STEP_SUMMARY) return
  const cell = (text) => text.replace(/[\\|`<*_]/g, '\\$&')
  const rows = flaky.map((test) => `| ${cell(`${test.file}:${test.line} › ${test.title}`)} | ${test.attempts} | ${cell(test.reason)} |\n`)
  const head = `\n### Passed only on a retry: ${flaky.length}\n\n| Test | Attempts | First failure |\n|---|---:|---|\n`
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, head + rows.join(''))
}

const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'manifest') manifest(args[0], Number(args[1]))
  else if (command === 'files') files(args[0], Number(args[1]), Number(args[2]))
  else if (command === 'lane') lane(args[0], Number(args[1]), args[2])
  else if (command === 'verify') verify(args[0], args[1])
  else throw new Error('usage: e2e-lanes.mjs manifest | files | lane | verify (the top of the file says with what)')
} catch (error) {
  // On stderr, because the output of the other commands goes to a file.
  console.error(`::error::${escaped(error.message)}`)
  process.exitCode = 1
}
