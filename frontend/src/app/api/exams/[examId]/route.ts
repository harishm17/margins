import { logServerError } from '@/lib/ops/log'
import { readSession } from '@/lib/auth/get-session'
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { toPublicQuestions } from '@/lib/learning/quiz-questions';

// Kept for API clients; the UI reads this through server queries.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ examId: string }> }
) {
  try {
    const session = await readSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { examId } = await params;

    // Fetch exam with project to verify ownership
    const exam = await prisma.sampleExam.findFirst({
      where: {
        id: examId,
        project: {
          userId: session.user.id,
        },
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!exam) {
      return NextResponse.json({ error: 'Exam not found' }, { status: 404 });
    }

    // No answer key: it is released only in a graded submission's results.
    return NextResponse.json({ exam: { ...exam, questions: toPublicQuestions(exam.questions) } });
  } catch (error) {
    logServerError('Error fetching exam', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
