import { logServerError } from '@/lib/ops/log'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { id, list, record } from '@/lib/api/fields'
import { readJson } from '@/lib/api/read-json'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/get-session'
import { prisma } from '@/lib/db/prisma'
import { Prisma } from '@prisma/client'

const metricEntrySchema = z.object({
  ttftMs: z.number().finite().nonnegative().max(60000).optional(),
  ttfaMs: z.number().finite().nonnegative().max(60000).optional(),
  speechMs: z.number().finite().nonnegative().max(600000).optional(),
  responseMs: z.number().finite().nonnegative().max(600000).optional(),
  toolLatencyMs: z.number().finite().nonnegative().max(600000).optional(),
  toolFailures: z.number().int().nonnegative().max(100).optional(),
  interrupts: z.number().int().nonnegative().max(50).optional(),
  endpointWaitMs: z.number().finite().nonnegative().max(60000).optional(),
  endOfSpeechToSoundMs: z.number().finite().nonnegative().max(600000).optional(),
  cutOff: z.boolean().optional(),
  recognizer: z.enum(['cloud', 'device', 'browser']).optional(),
  startedDuringSound: z.boolean().optional(),
  msSinceSound: z.number().finite().nonnegative().max(600000).optional(),
  startText: z.string().max(80).optional(),
  startOverlap: z.number().min(0).max(1).optional(),
  noSoundAfterMs: z.number().finite().nonnegative().max(600000).optional(),
  interruptTrigger: z.object({ words: z.string().max(80), overlap: z.number().min(0).max(1) }).strict().optional(),
  lastDetectedLanguage: z.string().max(8).regex(/^[a-z]{2,8}$/i).optional(),
}).strict()

const metricsSchema = z.object({
  sessionId: id(),
  entry: metricEntrySchema,
})

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuth()
    const limited = await enforceMutationLimit(auth.user.id)
    if (limited) return limited
    const parsed = await readJson(request, metricsSchema)
    if (!parsed.ok) return parsed.response
    const payload = parsed.data

    // Read and written under a lock on the session row: two entries posted at once are both kept.
    const stored = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ metrics: unknown }[]>`
        SELECT metrics FROM voice_drill_sessions
        WHERE id = ${payload.sessionId} AND user_id = ${auth.user.id}
        FOR UPDATE`
      if (rows.length === 0) return false
      const existing = rows[0].metrics as { entries?: Prisma.JsonObject[]; total?: number } | null
      const nextEntries = [...(existing?.entries || []), payload.entry].slice(-200)
      const totalCount = (existing?.total || existing?.entries?.length || 0) + 1
      await tx.voiceDrillSession.update({
        where: { id: payload.sessionId },
        data: {
          metrics: {
            entries: nextEntries,
            last: payload.entry,
            total: totalCount,
          },
          ...(payload.entry.lastDetectedLanguage
            ? { lastDetectedLanguage: payload.entry.lastDetectedLanguage }
            : {}),
        },
      })
      return true
    })

    if (!stored) {
      return NextResponse.json({ error: 'Session not found' }, { status: 404 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    logServerError('Voice metrics error', error)

    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Invalid input' }, { status: 400 })
    }

    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    return NextResponse.json({ error: 'Failed to store metrics' }, { status: 500 })
  }
}
