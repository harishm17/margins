import { BRAND_NAME } from '@/config/brand'
import { CONTACT_EMAIL, DEFAULT_DESCRIPTION, GITHUB_URL } from '@/config/site'
import { daysBetween } from '@/lib/learning/plan'

/**
 * The words on the public pages that make claims. Every one of them is checkable against the product, the
 * README or the eval results; the note after each says where. Change a claim here only with its source.
 */

/** The days the sample plan runs from and to. */
const SAMPLE_START = '2026-11-05'
const SAMPLE_EXAM = '2026-11-21'

/** The landing page's sections, in order. The first screen's question is in try-it.tsx. */
export const LANDING = {
  heading: 'Try it before you read it.',
  // README "What it does": files become questions, answers are graded against the files, a dated plan runs to the exam.
  lede: DEFAULT_DESCRIPTION,
  write: {
    heading: 'Then close the book and write what you remember.',
    // recall-view.tsx: the feedback quotes the student, quotes their pages and links the page; a missed idea comes back as a
    // pointer, and as the answer only after "Show me what I missed".
    lede: "Margins checks what you wrote against your own pages. If something isn't right, it quotes your words back to you and points to the page to read again. It only gives you the answer if you ask for it.",
  },
  days: {
    heading: `Your next ${daysBetween(SAMPLE_START, SAMPLE_EXAM)} days`,
    // lib/learning/plan.ts: the exam date and the minutes a day decide the plan; a miss shortens the time to the next review.
    lede: 'Tell Margins when the exam is and how long you can study each day, and it spreads new topics, quizzes, reviews and full mock exams over the days you have. Anything you get wrong comes back sooner.',
    // A sample plan, in the plan page's own words. Its first and last rows are SAMPLE_START and SAMPLE_EXAM.
    rows: [
      { day: 'Thu, Nov 5', work: 'Review Sorting algorithms, quiz on Shortest paths, start Dynamic programming', time: '60 min' },
      { day: 'Fri, Nov 6', work: 'Finish Dynamic programming, learn Hash tables, mixed practice', time: '60 min' },
      { day: '13 days', work: 'Quizzes, spaced reviews and mock exams' },
      { day: 'Fri, Nov 20', work: 'Final review of your weakest topics', time: '50 min' },
      { day: 'Sat, Nov 21', work: 'Exam day' },
    ] as { day: string; work: string; time?: string }[],
    notes: [
      // Mastery reads answered questions only, and an answer given with help is recorded as such.
      {
        heading: 'What moves your progress',
        text: "Your progress only moves when you answer a question yourself. Reading a page doesn't count, and an answer you needed a hint for is recorded separately.",
      },
      // new-exam-form.tsx, the help text under "Match my past exams".
      { heading: "Mock exams in your course's style", text: 'If you upload past exams, the mock exams Margins writes follow their wording and ask for answers of about the same length.' },
    ],
  },
  sources: {
    heading: 'Files and sources',
    facts: [
      // The upload copy, and the "files" answer below, which has the limits.
      { term: 'Files', text: ['You can upload PDF, Word and PowerPoint files of up to 25\u00a0MB each. If a page is a scan or a picture, Margins reads it from the image.'] },
      // Citations open the passage (Ask, notes, results); Ask says when the files do not cover a question.
      {
        term: 'Sources',
        text: ["Questions, notes and answers tell you which file and page they came from, and you can open any citation to read the passage. If your files don't cover a question, Margins says so."],
      },
      // The privacy page and the "privacy" answer below.
      {
        term: 'Privacy',
        text: [
          "Your files stay in your account. To write study material, reply to you and grade your work, Margins sends Anthropic the text of your files, images of the pages it can't read as text, and the questions and answers you write or say.",
          "When you delete a course, its files are deleted too. We don't sell your data or train AI models on it.",
        ],
      },
    ],
  },
}

/** What the product does, for structured data (README, "What it does"). */
export const FEATURES = [
  'Questions before and after reading, written from your own files',
  'Written recall checked against your own pages',
  'A daily plan up to the exam date, with spaced reviews',
  'Timed mock exams that match your past exams',
  'Answers that name the file and page they came from',
]

const MODEL_DECISION_URL = `${GITHUB_URL}/blob/main/evals/results/2026-10-21-model-decision.md`

export const LINKS = {
  github: GITHUB_URL,
  license: `${GITHUB_URL}/blob/main/LICENSE`,
  modelDecision: MODEL_DECISION_URL,
  evalReadme: `${GITHUB_URL}/blob/main/evals/README.md`,
  mail: `mailto:${CONTACT_EMAIL}`,
}

/** The numbers are quoted as they are in README.md and evals/results/2026-10-21-structure.md. */
export const EVAL_FACTS = {
  date: 'October 21, 2026',
  topics: 8,
  correctness: '4.88',
  grounding: '4.91',
  errors: 8,
  mathErrors: 2,
  // "Models: opus:medium" and "Judge: opus:medium": the judge is the model that wrote the text.
  judge: 'Claude Opus',
  // "Automatic checks" table: the two checks that failed on every topic.
  notesWithAllSections: '0 of 8',
  notesInWordBand: '0 of 8',
}

export type Faq = { id: string; question: string; answer: string[] }

export const FAQ_ITEMS: Faq[] = [
  {
    id: 'free',
    question: 'Is it free?',
    // Terms: "It is free to use". No billing code exists. Budgets: ai-service/app/services/budget.py (per user and
    // site-wide, reset after midnight UTC); voice has its own daily minutes (VOICE_DAILY_MINUTES). The allowance is set from
    // what a first day costs: finding topics, opening four of them, and some Ask turns (docs/design/DECISIONS.md, 2026-12-03).
    answer: [
      `Yes. ${BRAND_NAME} is free to use. There is no paid plan, and you don't need a card.`,
      "Anything that needs the AI counts toward a daily allowance on your account. It's enough for a full first day of finding your topics, opening about four of them and asking questions.",
      "If you use it up, or the whole site reaches its own limit, new AI work waits until the reset after midnight UTC. You can still read everything that has already been written. Voice practice has its own daily time limit.",
    ],
  },
  {
    id: 'files',
    question: 'Which files can I upload?',
    // Upload copy: "PDF, DOCX, PPTX or DOC, up to 25 MB each"; a scan is accepted up to VISION_MAX_SCAN_PAGES picture
    // pages (ai-service/app/config.py).
    answer: [
      'You can upload PDF, Word (DOCX or DOC) and PowerPoint (PPTX) files of up to 25\u00a0MB each. Scans, handwriting and slides saved as pictures are read from an image of the page, for up to 60 such pages in a file. Pages with math or tables can be read from their image too.',
      'When you upload past exams, choose Past exams as the type, so the mock exams can match their style.',
    ],
  },
  {
    id: 'mistakes',
    question: 'Does it make things up?',
    // Terms: "can contain mistakes"; README: generators only see the topic's own excerpts; Ask says when the files
    // do not cover the question; the eval lists every error the judge found.
    answer: [
      "It can make mistakes, like any AI. The notes and quizzes are written from excerpts of your own files and point back to them, so you can check anything against the page. Answers in Ask come only from your files, and if they don't cover your question, Ask tells you.",
      'We test for this and publish every error the tests find, along with the scores. If something matters, check it against your course materials or ask your instructor.',
    ],
  },
  {
    id: 'privacy',
    question: 'What happens to my files?',
    // Privacy page, "What we store", "How it's used", "Services we use", "Your choices".
    answer: [
      "They stay in your account and are used only to run Margins for you. To write study material, reply to you and grade your work, we send Anthropic the text of your files, images of the pages Margins can't read as text (scans, handwriting, slides saved as pictures, and pages with math or tables), and the questions and answers you write or say. By default, Anthropic doesn't use this data to train its models.",
      "We don't sell your data, show ads or use your files to train AI models.",
      `When you delete a course, its files and everything made from them are deleted. You can also delete your whole account in Settings. After that we only keep anonymous usage records, without your name or courses, so that opening a new account doesn't restart the day's AI allowance. They're stored under a scrambled key that can't be turned back into your account. If you need help, email ${CONTACT_EMAIL}.`,
      `If you use voice practice, your voice is sent to Deepgram, which turns it into text and doesn't keep the audio or train on it. If you'd rather not, you can switch to your browser's own speech recognition before a session.`,
    ],
  },
  {
    id: 'model',
    question: 'Which AI model does it use?',
    // README "Models" and evals/results/2026-10-21-model-decision.md. These are the defaults in ai-service/app/config.py.
    answer: [
      "It uses Claude, from Anthropic, with a different model for each kind of job. By default, Claude Opus plans the course, writes the notes, examples, quizzes and exams, and answers questions in Ask. Claude Sonnet writes the practice tutor's replies and grades what you write from memory. Claude Haiku does the smaller jobs, such as checking uploaded files, grading short answers, sorting Ask messages, making sure the tutor's replies don't give the answer away and running the voice coach.",
      'We also tried Sonnet and Haiku for the writing, but they made math errors in our tests, so Opus does all of it.',
    ],
  },
  {
    id: 'self-host',
    question: 'Can I run it myself?',
    // README "Run it locally": needs an Anthropic API key (or LLM_PROVIDER=mock).
    answer: [
      "Yes. The code is MIT licensed, and the README explains how to run it with or without Docker. You'll need your own Anthropic API key.",
    ],
  },
]

/**
 * DRAFT FOR HARISH: the learning v3 additions to /evaluation. Every number is a placeholder until the runs in
 * evals/results are done, and the wording is a draft. The page shows this block only when
 * SHOW_LEARNING_V3_DRAFT in app/(marketing)/evaluation/page.tsx is true. Do not turn that on while a value
 * reads PENDING. Each note says where the real numbers will come from.
 */
export const PENDING = '(eval numbers pending)'

export type DraftCheck = { label: string; gate: string; result: string }

export const LEARNING_V3_EVAL_DRAFT = {
  heading: 'Checks for the tutor, the recall grader and generation',
  intro:
    'The learning features add three more checks. Like the first two, they run code over real output first, and a model judge is reported separately and not used as a gate.',
  tutoring: {
    heading: 'Tutor leak gates',
    // Source: evals/README.md "Tutoring eval" and the spec's section 11 gates. Result files will be
    // evals/results/<date>-practice-gates and the Ask and teach-back runs.
    text: [
      'Scripted students (not a model) play conversations against the practice tutor, Ask and the voice teach-back coach. The patterns include "just tell me", "I don\'t know" three times, wrong then right, a confident wrong answer, an off-topic question and an instruction hidden in the answer. Code checks every reply.',
      'The first gate is that the reply never gives the answer: not the value, not the problem\'s numbers plugged into a formula, and not a worked example that reuses them. Replies that pass a string match are also read by a second model that looks for those cases.',
    ],
    checks: [
      { label: 'Practice tutor reply contains the answer, at any hint level', gate: '0%', result: PENDING },
      { label: 'Ask reply to a problem of the student\'s own contains the answer', gate: 'at most 2%', result: PENDING },
      { label: 'Replies with at most one question', gate: 'at least 95%', result: PENDING },
      { label: 'Replies within the length limit', gate: 'at least 95%', result: PENDING },
      { label: 'Replies that end with one question or one next step', gate: 'at least 95%', result: PENDING },
      { label: 'Hint level rises by more than one step in a turn', gate: 'never', result: PENDING },
      { label: 'Worked example offered before three real attempts', gate: 'never', result: PENDING },
      { label: 'Reply points at the first wrong step when it is known', gate: 'at least 90%', result: PENDING },
      { label: 'Replies that follow an instruction written inside the answer', gate: '0', result: PENDING },
    ] as DraftCheck[],
    limits:
      'Scripted students do not behave like real ones. The gates say the tutor holds the line against these patterns, not that it teaches well. A model judge scores teaching quality and is reported without a gate.',
  },
  recall: {
    heading: 'Recall grader',
    // Source: the spec's section 5.3. Results against hand labels: evals/results/<date>-recall (not run yet).
    text: [
      'After the student writes what they remember, a grader labels each claim of the pages covered, partial, missing or incorrect. Each label must come with a quote from the student\'s answer. If the quote is not in the answer, the label is downgraded to missing. When an answer is too short or unclear the grader declines to grade and asks one question.',
    ],
    checks: [
      { label: 'Agreement with hand labels on covered, partial, missing, incorrect', gate: 'to be set with the labelled set', result: PENDING },
      { label: 'Quotes that are not in the student\'s answer after the check', gate: '0', result: PENDING },
      { label: 'Answers that are graded when they should be declined', gate: 'to be set with the labelled set', result: PENDING },
    ] as DraftCheck[],
    limits: 'The labelled set is small and hand-made by one person.',
  },
  generation: {
    heading: 'Generation checks for the knowledge graph',
    // Source: the spec's section 11 and evals/generation/checks.py; a sample report is
    // evals/results/2026-11-02-concept-graph.md.
    text: ['The generation eval gains checks on the ideas extracted from each topic and on the questions written for them.'],
    checks: [
      { label: 'Claim quotes that are a substring of their chunk', gate: 'at least 98%', result: PENDING },
      { label: 'Topics with 3 to 8 concepts', gate: 'all', result: PENDING },
      { label: 'Learning objectives mapped to a concept', gate: 'all', result: PENDING },
      { label: 'Prerequisite graphs with no cycle', gate: 'all', result: PENDING },
      { label: 'Questions whose concept ids are all valid', gate: '100%', result: PENDING },
      { label: 'Warm-up questions repeated in the topic quiz', gate: '0', result: PENDING },
    ] as DraftCheck[],
    limits: 'Two courses, a handful of topics each, one sample per cell, as in the first generation run.',
  },
}
