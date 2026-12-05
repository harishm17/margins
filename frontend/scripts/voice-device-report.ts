/**
 * Prints the phone-test gates for one voice session (docs/voice-device-test.md). Read-only: one SELECT.
 *
 *   cd frontend && set -a && . ./.env && set +a && npx tsx scripts/voice-device-report.ts <session id> [--deliberate N] [--pauses N]
 *
 * --deliberate N: interruptions by speech the tester made on purpose (default 2, the number the test asks for).
 * --pauses N: deliberate mid-answer pauses the tester made (default 0); only used to print the cut-offs beyond them.
 * DATABASE_URL should be a read-only login (docs/deployment/RAILWAY.md says how to get the database address).
 */
import { PrismaClient } from '@prisma/client'
import { DELIBERATE_INTERRUPTIONS, buildDeviceReport, formatDeviceReport, type ReportEntry } from '../src/lib/voice/device-report'

// Its own client with logging off: a connection error must not print the host or the user.
const prisma = new PrismaClient({ log: [] })

function wholeNumberFlag(args: string[], name: string, fallback: number): number {
  const at = args.indexOf(name)
  if (at < 0) return fallback
  const value = Number(args[at + 1])
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} takes a whole number`)
  args.splice(at, 2)
  return value
}

async function main() {
  const args = process.argv.slice(2)
  const deliberate = wholeNumberFlag(args, '--deliberate', DELIBERATE_INTERRUPTIONS)
  const pauses = wholeNumberFlag(args, '--pauses', 0)
  const sessionId = args[0]
  if (!sessionId) throw new Error('Usage: npx tsx scripts/voice-device-report.ts <session id> [--deliberate N] [--pauses N]')
  const rows = await prisma.$queryRaw<{ metrics: unknown }[]>`SELECT metrics FROM voice_drill_sessions WHERE id = ${sessionId}`
  if (rows.length === 0) throw new Error('No voice session with that id.')
  const metrics = rows[0].metrics as { entries?: ReportEntry[]; total?: number } | null
  const entries = Array.isArray(metrics?.entries) ? metrics.entries : []
  console.log(formatDeviceReport(buildDeviceReport(entries, { total: metrics?.total ?? entries.length, deliberate, pauses })))
}

// Only the last line of the message is printed, as a second guard.
main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message.split('\n').pop() : 'Failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
