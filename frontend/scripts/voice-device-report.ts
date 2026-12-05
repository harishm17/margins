/**
 * Prints the phone-test gates for one voice session (docs/voice-device-test.md). Read-only: one SELECT.
 *
 *   cd frontend && set -a && . ./.env && set +a && npx tsx scripts/voice-device-report.ts <session id> [--deliberate N]
 *
 * N is how many interruptions by speech the tester made on purpose (default 2, the number the test asks for).
 */
import { prisma } from '../src/lib/db/prisma'
import { DELIBERATE_INTERRUPTIONS, buildDeviceReport, formatDeviceReport, type ReportEntry } from '../src/lib/voice/device-report'

async function main() {
  const args = process.argv.slice(2)
  const flag = args.indexOf('--deliberate')
  let deliberate = DELIBERATE_INTERRUPTIONS
  if (flag >= 0) {
    deliberate = Number(args[flag + 1])
    if (!Number.isInteger(deliberate) || deliberate < 0) throw new Error('--deliberate takes a whole number')
    args.splice(flag, 2)
  }
  const sessionId = args[0]
  if (!sessionId) throw new Error('Usage: npx tsx scripts/voice-device-report.ts <session id> [--deliberate N]')
  const rows = await prisma.$queryRaw<{ metrics: unknown }[]>`SELECT metrics FROM voice_drill_sessions WHERE id = ${sessionId}`
  if (rows.length === 0) throw new Error('No voice session with that id.')
  const metrics = rows[0].metrics as { entries?: ReportEntry[]; total?: number } | null
  const entries = Array.isArray(metrics?.entries) ? metrics.entries : []
  console.log(formatDeviceReport(buildDeviceReport(entries, metrics?.total ?? entries.length, deliberate)))
}

// Only the last line of the message is printed: a connection error can carry the database address on its first lines.
main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message.split('\n').pop() : 'Failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
