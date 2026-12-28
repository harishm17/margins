import { logServerError } from '@/lib/ops/log'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { readJson } from '@/lib/api/read-json'
import { readSession } from '@/lib/auth/get-session'
import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { z } from 'zod';
import { deleteQueuedFilesNow } from '@/lib/storage/pending-deletions';
import { deleteMaterial } from '@/lib/materials/references';
import { withTransactionRetry } from '@/lib/learning/transaction-retry';
import { startRequoteJobs } from '@/lib/materials/requote-jobs';
import { canBeTopicSource, isMaterialRole } from '@/lib/materials/role';
import { startExamProfileJob, startExamRelevanceJob } from '@/lib/exams/style-jobs';

const roleSchema = z.object({
  role: z.string().max(20).refine(isMaterialRole, 'Role must be content, syllabus, exam or other'),
});

/**
 * PATCH /api/materials/[materialId]  { role: 'content' | 'syllabus' | 'exam' | 'other' }
 *
 * The student's say on what a file is for. A syllabus or past exam is never a topic source: when a
 * file becomes one, the topic sources and chunk mappings that came from it are removed, so topics
 * stop being taught from it at once (the content already written stays). Making a file content
 * again adds nothing by itself; "Find topics again" places its sections.
 *
 * Past exams: a file that becomes an exam gets a style profile (a background job, once it has text)
 * and the course's exam-relevant topics are recomputed; a file that stops being one loses its
 * profile and the topics are recomputed. A file still being processed is handled by the AI service
 * when it finishes chunking, from the role it has then.
 * 200: { material: { id, role, removedSources } }
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ materialId: string }> }
) {
  try {
    const session = await readSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const limited = await enforceMutationLimit(session.user.id);
    if (limited) return limited;
    const { materialId } = await params;

    const parsed = await readJson(req, roleSchema);
    if (!parsed.ok) return parsed.response;
    const role = parsed.data.role as 'content' | 'syllabus' | 'exam' | 'other';

    const material = await prisma.material.findFirst({
      where: { id: materialId, project: { userId: session.user.id } },
      select: {
        id: true,
        role: true,
        projectId: true,
        validationStatus: true,
        _count: { select: { materialChunks: true } },
      },
    });
    if (!material) {
      return NextResponse.json({ error: 'Material not found' }, { status: 404 });
    }

    const wasExam = material.role === 'exam';
    const removedSources = await prisma.$transaction(async (tx) => {
      // The profile and the question map describe a past exam: they go as soon as the file is no longer one.
      await tx.material.update({
        where: { id: materialId },
        data: { role, ...(role !== 'exam' ? { styleProfile: Prisma.DbNull, examTopicMap: Prisma.DbNull } : {}) },
      });
      if (canBeTopicSource(role)) return 0;
      const removed = await tx.topicSource.deleteMany({ where: { materialId } });
      await tx.topicChunkMapping.deleteMany({ where: { chunk: { materialId } } });
      return removed.count;
    });

    if ((role === 'exam') !== wasExam) {
      const userId = session.user.id;
      const ready = material.validationStatus === 'valid' && material._count.materialChunks > 0;
      // The role is saved whatever happens here, as with the jobs after a delete.
      try {
        if (role === 'exam' && ready) await startExamProfileJob(userId, material.projectId, materialId);
        if (ready || wasExam) await startExamRelevanceJob(userId, material.projectId);
      } catch (error) {
        logServerError('Could not start the past exam jobs after a role change', error, { projectId: material.projectId });
      }
    }

    return NextResponse.json({ material: { id: materialId, role, removedSources } });
  } catch (error) {
    logServerError('Error updating material', error);
    return NextResponse.json({ error: 'Failed to update material' }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ materialId: string }> }
) {
  try {
    const session = await readSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const limited = await enforceMutationLimit(session.user.id);
    if (limited) return limited;

    const { materialId } = await params;

    // Fetch material and verify ownership
    const material = await prisma.material.findFirst({
      where: {
        id: materialId,
        project: {
          userId: session.user.id,
        },
      },
      select: {
        id: true,
        gcsPath: true,
        projectId: true,
        role: true,
      },
    });

    if (!material) {
      return NextResponse.json({ error: 'Material not found' }, { status: 404 });
    }

    // The rules for everything that points at the file are in lib/materials/references.ts: the row and its queued file go
    // in one transaction (either both happen or neither; the AI service's reaper removes queued files and retries failures),
    // the student's notes on it stay, the claims taken from it go.
    // ?onlyIfUploading=1 (a dismissed failed upload): the row goes only if it is still uploading, decided under the row's lock.
    const queued = await withTransactionRetry(() =>
      prisma.$transaction((tx) =>
        req.nextUrl.searchParams.get('onlyIfUploading') === '1' ? deleteMaterial(tx, material, { onlyIfUploading: true }) : deleteMaterial(tx, material)
      )
    );
    if (queued === null) return NextResponse.json({ success: true, kept: true });
    await deleteQueuedFilesNow(queued);

    // The delete stands whatever happens to the jobs that follow it: a follow-up that fails is logged, not answered as a failed delete.
    // Ideas left with no claim are looked for again in the topic's other files.
    try {
      await startRequoteJobs(session.user.id, material.projectId);
    } catch (error) {
      logServerError('Could not start re-quote jobs after a file delete', error, { projectId: material.projectId });
    }

    // Topics the deleted exam made relevant are no longer.
    if (material.role === 'exam') {
      try {
        await startExamRelevanceJob(session.user.id, material.projectId);
      } catch (error) {
        logServerError('Could not start the exam relevance job after a file delete', error, { projectId: material.projectId });
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logServerError('Error deleting material', error);
    return NextResponse.json(
      { error: 'Failed to delete material' },
      { status: 500 }
    );
  }
}
