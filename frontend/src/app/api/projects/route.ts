import { logServerError } from '@/lib/ops/log'
import { enforceMutationLimit } from '@/lib/api/rate-limit'
import { assertQuota, quota, quotaErrorResponse, quotaResponse } from '@/lib/api/quota'
import { readJson } from '@/lib/api/read-json'
import { readSession } from '@/lib/auth/get-session'
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { z } from 'zod';
import { examDateColumn } from '@/lib/learning/plan-settings';
import { dailyMinutesSchema, examDateSchema } from '@/lib/learning/plan-settings-schema';

const createProjectSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).nullable().optional(),
  // Optional: the exam date (YYYY-MM-DD) and minutes the student can study each day.
  examDate: examDateSchema.optional(),
  dailyMinutes: dailyMinutesSchema.optional(),
});

export async function POST(req: NextRequest) {
  try {
    const session = await readSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const limited = await enforceMutationLimit(session.user.id);
    if (limited) return limited;

    const validation = await readJson(req, createProjectSchema)
    if (!validation.ok) return validation.response

    const { name, description, examDate, dailyMinutes } = validation.data;

    const project = await prisma.$transaction(async (tx) => {
      await assertQuota(tx, session.user, 'courses');
      return tx.project.create({
        data: {
          userId: session.user.id,
          name,
          description,
          status: 'setup',
          ...(examDate !== undefined ? { examDate: examDateColumn(examDate) } : {}),
          ...(dailyMinutes !== undefined ? { dailyMinutes } : {}),
        },
      });
    });

    return NextResponse.json({ project });
  } catch (error) {
    const refused = quotaErrorResponse(error);
    if (refused) return refused;
    logServerError('Error creating project', error);
    return NextResponse.json(
      { error: 'Failed to create project' },
      { status: 500 }
    );
  }
}
