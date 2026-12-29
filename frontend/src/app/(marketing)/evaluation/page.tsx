import * as React from 'react'
import type { Metadata } from 'next'
import { ArrowUpRight, CaretDown } from '@phosphor-icons/react/dist/ssr'
import { touchInlineHit } from '@/components/ui/styles'
import { cn } from '@/lib/utils'
import { BRAND_NAME } from '@/config/brand'
import { AUTHOR, GITHUB_URL, SITE_URL } from '@/config/site'
import { EVAL_FACTS, LEARNING_V3_EVAL_DRAFT, type DraftCheck } from '@/features/marketing/content'
import { EVAL_FILES, GENERATION, MODEL_CHOICE, RETRIEVAL } from '@/features/marketing/evals'
import { LegalContents } from '@/features/marketing/legal-page'

/**
 * DRAFT FOR HARISH. Shows the learning v3 sections from LEARNING_V3_EVAL_DRAFT. Keep this false until the eval
 * runs are done and every "(eval numbers pending)" has a real number and a source file. The text is a draft too.
 */
const SHOW_LEARNING_V3_DRAFT = false

const PATH = '/evaluation'
const TITLE = 'How Margins is evaluated'
const DESCRIPTION =
  'The method and latest results of the two Margins evaluations: finding the right pages in course files, and the quality of the notes and quizzes it writes. Sample sizes, limits and failed checks included.'
const PUBLISHED = '2026-10-28'
const MODIFIED = '2026-11-04'

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: PATH },
  openGraph: {
    type: 'article',
    siteName: BRAND_NAME,
    url: PATH,
    title: `${TITLE} - ${BRAND_NAME}`,
    description: DESCRIPTION,
    publishedTime: PUBLISHED,
    modifiedTime: MODIFIED,
    authors: [AUTHOR.name],
  },
  twitter: { card: 'summary_large_image', title: `${TITLE} - ${BRAND_NAME}`, description: DESCRIPTION },
}

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'Article',
  '@id': `${SITE_URL}${PATH}#article`,
  headline: TITLE,
  description: DESCRIPTION,
  url: `${SITE_URL}${PATH}`,
  mainEntityOfPage: `${SITE_URL}${PATH}`,
  datePublished: PUBLISHED,
  dateModified: MODIFIED,
  inLanguage: 'en',
  author: { '@type': 'Person', '@id': `${AUTHOR.url}#person`, name: AUTHOR.name, url: AUTHOR.url },
  publisher: { '@type': 'Organization', '@id': `${SITE_URL}/#organization`, name: BRAND_NAME, url: SITE_URL },
}

const h2 = 'mt-14 scroll-mt-4 text-reading-h2 text-fg'
const h3 = 'mt-8 text-heading text-fg'
const p = 'mt-4 text-reading text-fg-2'
const ul = 'mt-4 flex list-disc flex-col gap-3 pl-6 text-reading text-fg-2 marker:text-fg-3'
const link = `${touchInlineHit} rounded-chip text-accent underline underline-offset-4 hover:text-accent-hover`
const th = 'px-3 py-2 text-left text-small font-medium text-fg'
const td = 'px-3 py-2 text-small text-fg-2 tabular'

const CONTENTS = [
  { id: 'retrieval', heading: 'Finding the right pages' },
  { id: 'generation', heading: 'Quality of the study material' },
  { id: 'model-choice', heading: 'Model choice' },
  { id: 'raw-results', heading: 'Result files' },
]

function External({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={`${link} inline-flex items-center gap-1`}>
      {children} <ArrowUpRight aria-hidden="true" className="size-3.5" />
    </a>
  )
}

type Cell = string | { text: string; strong?: boolean }
const cellText = (cell: Cell) => (typeof cell === 'string' ? cell : cell.text)
const cellStrong = (cell: Cell) => typeof cell !== 'string' && !!cell.strong

/**
 * One table, drawn two ways: a real table from 640px (in a scrollable region, so it stays inside the page and reachable from the
 * keyboard), and on a phone one block per row with its label and value pairs, so nothing needs a sideways swipe. Only one of the
 * two is displayed at a time, so a screen reader meets the numbers once.
 */
function DataTable({
  caption,
  rowHeader,
  columns,
  rows,
  minWidth = 520,
}: {
  caption: string
  rowHeader: string
  columns: string[]
  rows: { label: string; values: Cell[] }[]
  minWidth?: number
}) {
  // A column of bare figures sits on the right under its name; nothing in the table breaks inside a word or a number.
  const figures = columns.map((_, i) => rows.every((row) => /^[$\d.,%]+$/.test(cellText(row.values[i]))))
  return (
    <>
      <div role="region" aria-label={caption} tabIndex={0} className="mt-5 hidden overflow-x-auto rounded-control border border-border sm:block">
        <table className="w-full border-collapse [overflow-wrap:normal]" style={{ minWidth }}>
          <caption className="px-3 pb-1 pt-3 text-left text-small text-fg-2">{caption}</caption>
          <thead>
            <tr className="border-b border-border">
              <th scope="col" className={th}>
                {rowHeader}
              </th>
              {columns.map((column, i) => (
                <th key={column} scope="col" className={cn(th, figures[i] && 'text-right')}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row" className={`${th} font-normal`}>
                  {row.label}
                </th>
                {row.values.map((value, i) => (
                  <td key={columns[i]} className={cn(td, figures[i] && 'text-right', cellStrong(value) && 'font-medium text-fg')}>
                    {cellText(value)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-5 sm:hidden">
        <p className="text-small text-fg-2">{caption}</p>
        <ul className="mt-2 divide-y divide-border rounded-control border border-border">
          {rows.map((row) => (
            <li key={row.label} className="px-3 py-3">
              <p className="text-small font-medium text-fg">{row.label}</p>
              <dl className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
                {columns.map((column, i) => (
                  <React.Fragment key={column}>
                    <dt className="text-small text-fg-2">{column}</dt>
                    <dd className={`text-right text-small tabular ${cellStrong(row.values[i]) ? 'font-medium text-fg' : 'text-fg-2'}`}>
                      {cellText(row.values[i])}
                    </dd>
                  </React.Fragment>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}

/** Method, tables and limits sit behind one closed disclosure per section: the page reads as a summary first. */
function Disclosure({ summary, of, children }: { summary: string; /** The section it belongs to, for a screen reader's list of controls. */ of: string; children: React.ReactNode }) {
  return (
    <details className="group mt-5 rounded-card border border-border">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-card px-4 py-2 text-small font-medium text-fg hover:bg-surface-2 [&::-webkit-details-marker]:hidden">
        <span>
          {summary}
          <span className="sr-only">: {of}</span>
        </span>
        <CaretDown aria-hidden="true" className="size-4 shrink-0 text-fg-3 transition-transform duration-180 group-open:rotate-180" />
      </summary>
      <div className="px-4 pb-5">{children}</div>
    </details>
  )
}

const STATUS = { failed: 'Failed', flagged: 'Flagged for reading', passed: 'Passed' }

/** Draft block (see SHOW_LEARNING_V3_DRAFT): one heading, its text, a gate table and the limits. */
function DraftSection({
  section,
}: {
  section: { heading: string; text: string[]; checks: DraftCheck[]; limits: string }
}) {
  return (
    <>
      <h3 className={h3}>{section.heading}</h3>
      {section.text.map((paragraph) => (
        <p key={paragraph} className={p}>
          {paragraph}
        </p>
      ))}
      <DataTable
        caption={`${section.heading}: gate and result.`}
        rowHeader="Check"
        columns={['Gate', 'Result']}
        rows={section.checks.map((check) => ({ label: check.label, values: [check.gate, check.result] }))}
      />
      <p className={p}>{section.limits}</p>
    </>
  )
}

export default function EvaluationPage() {
  return (
    <article className="mx-auto w-full max-w-[660px] px-4 pb-24 pt-10 md:px-8 md:pt-16">
      <h1 className="text-section text-fg">{TITLE}</h1>
      <p className="mt-6 text-reading text-fg-2">
        {BRAND_NAME} has two evaluations. One measures how well it finds the pages of your course material that explain
        a topic. The other writes notes, worked examples, practice problems and a quiz for topics from two real courses,
        then checks the result in code and has a judge, which is another call to an AI model, score it and list its errors.
      </p>
      <p className={p}>
        The runs are from October 20 and 21, 2026. The numbers are copied from the result files in the repository, which
        are linked at the end.
      </p>

      <section aria-labelledby="for-you" className="mt-8 rounded-card border border-border bg-surface-2 p-4">
        <h2 id="for-you" className="text-heading text-fg">
          What this means for you
        </h2>
        <dl className="mt-3 flex flex-col gap-4 text-copy text-fg-2">
          <div>
            <dt className="font-medium text-fg">Mistakes in the study material</dt>
            <dd>
              In the latest run the judge scored correctness {EVAL_FACTS.correctness} out of 5 and listed{' '}
              {GENERATION.errors} errors in {GENERATION.topics} topics, {GENERATION.mathErrors} of them in math. The judge
              is the same model that writes the text, so this is a limited check.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-fg">Pages read from an image</dt>
            <dd>
              Checked separately on 20 pages (December 3, 2026). On scans and handwriting no words were dropped or made up,
              and 61% of printed formulas and 56% of handwritten ones came out exactly. On typed pages with math it was 94
              to 100% of formulas and 98% of table cells.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-fg">The practice tutor, Ask and the voice coach</dt>
            <dd>
              Scripted conversations check whether they give the answer away (November 2, 2026). Those results are not on
              this page yet. They are in{' '}
              <a href={`${GITHUB_URL}/tree/main/evals/results`} className={link}>
                the repository
              </a>
              .
            </dd>
          </div>
          <div>
            <dt className="font-medium text-fg">Not checked</dt>
            <dd>
              How often the recall grader agrees with a person&apos;s own grading, and whether students learn more with{' '}
              {BRAND_NAME}.
            </dd>
          </div>
        </dl>
      </section>

      <div className="mt-8">
        <LegalContents sections={CONTENTS} />
      </div>

      <h2 id="retrieval" className={h2}>Finding the right pages</h2>
      <p className={p}>
        Over {RETRIEVAL.topics} topics, the search the app uses now scored {RETRIEVAL.rows[0].values[1]} for how near the
        top it puts the first right page, where 1 means it always comes first. The old search scored{' '}
        {RETRIEVAL.rows[2].values[1]}. The test files were chapters from three textbooks, which are tidier than most course
        files, and one person wrote the topics.
      </p>
      <Disclosure summary="Method, results and limits" of="finding the right pages">
      <p className={p}>
        Margins splits your files into short passages, called chunks. When it finds a topic, it looks up the chunks about
        it and stores the top {RETRIEVAL.k}. The notes, quizzes and exams for that topic are written from those chunks
        only, so a right chunk that is not among them cannot be used.
      </p>
      <p className={p}>
        The test asks two things about topics whose pages are known: how many of the right chunks are in that top{' '}
        {RETRIEVAL.k}, and how high they are ranked.
      </p>

      <h3 className={h3}>Method</h3>
      <ul className={ul}>
        <li>
          The corpus is chapters from three OpenStax textbooks (CS, science, social science): {RETRIEVAL.chunks} chunks,
          ingested through the app&apos;s real chunker and real embedder.
        </li>
        <li>
          There are {RETRIEVAL.topics} topics, each with a name, a description and keywords, shaped like what the topic
          extractor produces. Each lists the section whose chunks count as relevant.
        </li>
        <li>
          For every topic the test calls the app&apos;s retrieval the way the app does, with the same arguments and
          the same number of results. Relevance is binary and averaged over topics.
        </li>
      </ul>

      <h3 className={h3}>Results</h3>
      {/* The column names are the field's own; each gets one plain line here, before the numbers. */}
      <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-1 text-small text-fg-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
        <dt className="font-medium text-fg">recall@{RETRIEVAL.k}</dt>
        <dd className="mb-2 sm:mb-0">Of the right chunks, the share that made it into the top {RETRIEVAL.k}.</dd>
        <dt className="font-medium text-fg">MRR</dt>
        <dd className="mb-2 sm:mb-0">How high the first right chunk ranks. 1 means it is first.</dd>
        <dt className="font-medium text-fg">nDCG@{RETRIEVAL.k}</dt>
        <dd className="mb-2 sm:mb-0">
          Normalized discounted cumulative gain: how well all the right chunks are ordered, with the highest ones counting most.
        </dd>
        <dt className="font-medium text-fg">hit@5</dt>
        <dd>Whether at least one right chunk is in the first five.</dd>
      </dl>
      <DataTable
        caption={`Retrieval, run of October 20, 2026. Hybrid search with fusion, the search the app uses now, finds and ranks the right pages best. Averages over ${RETRIEVAL.topics} topics, top ${RETRIEVAL.k}.`}
        rowHeader="System"
        columns={RETRIEVAL.columns}
        rows={RETRIEVAL.rows}
      />
      <p className={p}>
        The old search found nearly all the relevant chunks within {RETRIEVAL.k} but ranked them badly. Fusion is the
        large change. Against vector search only the gap is smaller: MRR 0.961 against 0.934, and nDCG 0.932 against
        0.917.
      </p>
      <p className={p}>
        recall@24 is high for almost any method on this corpus, so the useful signal is in the ordering (MRR, nDCG and
        hit@5).
      </p>

      <h3 className={h3}>Limits</h3>
      <ul className={ul}>
        <li>
          <strong className="font-medium text-fg">Small corpus.</strong> About 300 chunks across three documents, and
          K = {RETRIEVAL.k} is 8% of it. The corpus is also tidy: well-structured textbook prose, not scanned slides or
          lecture notes.
        </li>
        <li>
          <strong className="font-medium text-fg">{RETRIEVAL.topics} topics, one writer.</strong> The topics were
          written by one person, not generated by the topic extractor, so they are cleaner than real extractor output.
          Per-topic numbers are noisy.
        </li>
        <li>
          <strong className="font-medium text-fg">Relevance by section is an approximation.</strong> A chunk in another
          section that also explains the topic is counted as wrong.
        </li>
        <li>
          <strong className="font-medium text-fg">Tuned on this corpus.</strong> The similarity floor and the full-text
          query were chosen by looking at these {RETRIEVAL.topics} topics. A different corpus may want a different floor.
        </li>
        <li>
          <strong className="font-medium text-fg">One embedder, English only.</strong> Results are for the default local
          embedding model, and the full-text search is English only.
        </li>
      </ul>

      </Disclosure>

      <h2 id="generation" className={h2}>Quality of the study material</h2>
      <p className={p}>
        The judge scored correctness {EVAL_FACTS.correctness} out of 5. Two automatic checks failed: the notes were missing
        expected sections, and their length was outside the range asked for. Each of the {GENERATION.topics} topics was
        written once, from two courses.
      </p>
      <Disclosure summary="Method, results and limits" of="quality of the study material">
      <p className={p}>
        The latest run is from October 21, 2026. It generated {GENERATION.topics} topics ({GENERATION.topicsPerCourse}{' '}
        from MIT 18.05, probability and statistics, and {GENERATION.topicsPerCourse} from MIT 6.006, algorithms) with
        Claude Opus at medium effort. Each topic got notes, worked examples, practice problems and a quiz: 3 examples of
        each kind, 10 quiz questions, medium difficulty. The topics came from the app&apos;s course planner.
      </p>

      <h3 className={h3}>Automatic checks</h3>
      <p className={p}>
        No model is involved. These checks look for patterns in the text, so they find things worth reading and do not
        show that the content is right. The table has every check the output failed; the report has the rest.
      </p>
      <DataTable
        caption={`Automatic checks, run of October 21, 2026, over ${GENERATION.topics} topics.`}
        rowHeader="Check"
        columns={['Result', 'Status']}
        rows={GENERATION.checks.map((check) => ({
          label: check.label,
          values: [check.value, { text: STATUS[check.status], strong: check.status === 'failed' }],
        }))}
      />
      <p className={p}>
        The recall-copy check was tightened after the run. On the stored outputs it now finds 4 of 32 numeric quiz
        questions (12%) that restate a worked example. The report&apos;s own table still shows the earlier 50%.
      </p>

      <h3 className={h3}>Judge scores</h3>
      <p className={p}>
        The judge is Claude Opus at medium effort, the same model that wrote the content. It sees the source excerpts
        and is not told which model wrote what, but a model grading its own output is not an independent reviewer, so
        read the judge scores as limited evidence.
      </p>
      <DataTable
        caption={`Judge scores out of 5, mean over ${GENERATION.judgedItems} judged items (topic and content type pairs).`}
        rowHeader="Measure"
        columns={['Score']}
        rows={GENERATION.judgeScores.map((score) => ({ label: score.label, values: [score.value] }))}
        minWidth={0}
      />
      <p className={p}>
        The judge listed {GENERATION.errors} errors, {GENERATION.mathErrors} of them mathematical: a heap-building
        explanation that gave about 1.44n swaps where the exact total is at most n - 1, and an index range that was off
        by one. The report lists all {GENERATION.errors}. The judge can be wrong, so check an error before relying on
        it.
      </p>
      <p className={p}>
        Cost per topic, all four content types: {GENERATION.costPerTopic}. The run cost {GENERATION.totalSpend} in
        total, with the judge.
      </p>

      <h3 className={h3}>Limits</h3>
      <ul className={ul}>
        <li>
          <strong className="font-medium text-fg">One sample per cell.</strong> Each topic, model and content type is
          generated once. Model output varies run to run.
        </li>
        <li>
          <strong className="font-medium text-fg">Small corpora.</strong> Two MIT OpenCourseWare courses, four topics
          each.
        </li>
        <li>
          <strong className="font-medium text-fg">Excerpts, not the whole course.</strong> The judge and the grounding
          check see only the 24 excerpts each topic is mapped to.
        </li>
        <li>
          <strong className="font-medium text-fg">Checks look for patterns.</strong> Zero hits means none were found, not
          that none exist.
        </li>
      </ul>

      </Disclosure>

      <h2 id="model-choice" className={h2}>Model choice</h2>
      <p className={p}>
        Only Claude Opus passes the quality rule for every kind of content, so notes, examples, practice, quizzes and
        exams stay on Opus at medium effort.
      </p>
      <Disclosure summary="The rule and the comparison" of="model choice">
      <p className={p}>
        Before the run, a rule was set: per purpose, the cheapest model whose judge correctness mean is at least 4.5 with
        no mathematical error, and whose teaching and question-quality mean is within 0.3 of Opus. The runs used the
        same two courses ({GENERATION.topicsPerCourse} topics each) and the same Opus judge, which is also one of the
        three models.
      </p>
      <DataTable
        caption={`Model choice, runs of ${MODEL_CHOICE.runs}. Only Opus passes the rule for every content type. Cost per topic covers the four content types.`}
        rowHeader="Model"
        columns={MODEL_CHOICE.columns}
        rows={MODEL_CHOICE.rows}
      />
      <p className={p}>
        Sonnet and Haiku fail the rule for every content type: math errors in notes, worked examples and quizzes, and
        teaching about a point below Opus. Opus at low effort costs $0.52 per topic (16% less), but its sample was
        partial and its teaching mean was lower, so it is not used.
      </p>
      <p className={p}>
        To control cost, Margins writes material when a student opens a topic, instead of using a weaker model.
      </p>
      </Disclosure>

      {SHOW_LEARNING_V3_DRAFT ? (
        <>
          <h2 className={h2}>{LEARNING_V3_EVAL_DRAFT.heading}</h2>
          <p className={p}>{LEARNING_V3_EVAL_DRAFT.intro}</p>
          <DraftSection section={LEARNING_V3_EVAL_DRAFT.tutoring} />
          <DraftSection section={LEARNING_V3_EVAL_DRAFT.recall} />
          <DraftSection section={LEARNING_V3_EVAL_DRAFT.generation} />
        </>
      ) : null}

      <h2 id="raw-results" className={h2}>Result files</h2>
      <p className={p}>Every table on this page comes from one of the result files in the public repository.</p>
      <Disclosure summary="Show the files" of="result files">
      <ul className={ul}>
        <li>
          <External href={EVAL_FILES.retrieval}>Finding the right pages: the search the app uses now (2026-10-20)</External>
        </li>
        <li>
          <External href={EVAL_FILES.retrievalBaseline}>Finding the right pages: the old search it replaced (2026-10-20)</External>
        </li>
        <li>
          <External href={EVAL_FILES.retrievalComparison}>Finding the right pages: old and new side by side (2026-10-20)</External>
        </li>
        <li>
          <External href={EVAL_FILES.generation}>Quality of notes, examples, practice and quizzes, with every error the judge listed (2026-10-21)</External>
        </li>
        <li>
          <External href={EVAL_FILES.modelChoice}>Which model writes each kind of content: Opus, Sonnet and Haiku compared (2026-10-20)</External>
        </li>
        <li>
          <External href={EVAL_FILES.opusEffort}>Whether lower effort is good enough: Opus low against medium (2026-10-21)</External>
        </li>
        <li>
          <External href={EVAL_FILES.modelDecision}>Why the app uses Opus at medium effort (2026-10-21)</External>
        </li>
        <li>
          <External href={EVAL_FILES.readme}>The evals README: method, metrics and limitations</External>
        </li>
      </ul>
      <p className={p}>
        The courses are MIT OpenCourseWare materials and the textbooks are from OpenStax, both under CC BY-NC-SA 4.0, so
        the source text is not committed to the repository.
      </p>
      </Disclosure>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
    </article>
  )
}
