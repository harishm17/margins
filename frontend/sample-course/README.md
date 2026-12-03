# The sample course bundle

A new account's Home offers this course (`src/lib/sample-course/`): OpenStax Biology 2e, chapter 7, sections 7.1 to 7.4
(CC BY 4.0), read by the real pipeline in the batch run of 2026-12-03. Without `manifest.json` here the offer stays hidden.

The folder is in the repository and the web app's image copies it (`Dockerfile`, runner stage), so the bundle ships with
the code that reads it. The repository is public, so the material must be licensed for redistribution with credit
(CC BY or CC BY-SA; never NC or ND), and the credit in `manifest.json` names its source, authors, licence and what was
changed.

Export it once from a course the real pipeline made (the batch run):

    npx tsx scripts/export-sample-course.ts --project <course id> --id <bundle id> --credit credit.json

It replaces `manifest.json`, `course.json` and `files/` here and leaves this README.
