/**
 * Writes the sample course bundle (src/lib/sample-course/bundle.ts) from a course in a database.
 *
 * Run it once, after the real pipeline has read the sample files and written every topic of the course:
 *   cd frontend && DATABASE_URL=... npx tsx scripts/export-sample-course.ts --project <courseId> --id <bundle-id> \
 *     --credit credit.json [--out sample-course] [--name "Course name"]
 *
 * credit.json: { "title", "authors": [], "licence", "licenceUrl"?, "sourceUrl", "changes" } - what the material is, who made
 * it, the licence, where it came from and what was changed. Files are read from the storage the course was made in
 * (LOCAL_UPLOADS_DIR, or the bucket when S3_BUCKET is set). The bundle files in the output folder are replaced; its README stays.
 * Prints what was written and anything that makes the course less than finished (a topic with no notes, no warm-up, no concepts).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { prisma } from '@/lib/db/prisma'
import { readCredit } from '@/lib/sample-course/bundle'
import { exportSampleCourse } from '@/lib/sample-course/export'

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function main() {
  const projectId = option('project')
  const id = option('id')
  const creditFile = option('credit')
  if (!projectId || !id || !creditFile) {
    console.error('Usage: npx tsx scripts/export-sample-course.ts --project <courseId> --id <bundle-id> --credit credit.json [--out sample-course] [--name "..."]')
    process.exit(2)
  }
  const credit = readCredit(JSON.parse(readFileSync(creditFile, 'utf8')))
  if (!credit) {
    console.error('credit.json needs title, authors (a list), licence, sourceUrl and changes')
    process.exit(2)
  }
  const outDir = path.resolve(option('out') ?? 'sample-course')
  const report = await exportSampleCourse(prisma, { projectId, outDir, id, credit, name: option('name') })
  console.log(`Wrote ${outDir}: ${report.manifest.counts.materials} files, ${report.manifest.counts.topics} topics, ${report.manifest.counts.chunks} chunks, ${report.manifest.counts.figures} figures; ${report.files} stored files, ${(report.bytes / 1024 / 1024).toFixed(2)} MB`)
  for (const warning of report.warnings) console.warn(`  not finished: ${warning}`)
  if (report.warnings.length > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
