import { logServerError } from '@/lib/ops/log'
import { readSession } from '@/lib/auth/get-session'
import { Readable } from 'node:stream'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { openStoredFile } from '@/lib/storage/files'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Only these are ever stored (ai-service figure_sink.py); anything else in the row is refused, never served. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg'])

/**
 * One picture, chart or diagram of an uploaded file, as the reader shows it in the passage. Only the owner of the
 * material's course can read it; anyone else (or an unknown material or key) gets the same 404. The image is looked up
 * by the material and the figure key in the chunk text, never by a path from the request.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ materialId: string; figureKey: string }> }) {
  const session = await readSession()
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { materialId, figureKey } = await params
  const figure = await prisma.materialFigure.findFirst({
    where: { materialId, key: figureKey, material: { project: { userId: session.user.id } } },
    select: { storagePath: true, mime: true },
  })
  if (!figure || !IMAGE_TYPES.has(figure.mime)) {
    return NextResponse.json({ error: 'Figure not found' }, { status: 404 })
  }

  let stored
  try {
    stored = await openStoredFile(figure.storagePath)
  } catch (error) {
    logServerError('Could not open figure', error)
    return NextResponse.json({ error: 'The figure could not be read right now' }, { status: 502 })
  }
  if (!stored) {
    return NextResponse.json({ error: 'The stored figure was not found' }, { status: 404 })
  }

  return new Response(Readable.toWeb(stored.stream()) as ReadableStream<Uint8Array>, {
    status: 200,
    headers: {
      'Content-Type': figure.mime,
      'Content-Length': String(stored.size),
      'Content-Disposition': 'inline',
      // A figure's object name is new whenever the file is chunked again, but its key is not: keep the cache short.
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
