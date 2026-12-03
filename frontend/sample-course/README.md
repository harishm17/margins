# The sample course bundle

A new account's Home offers this course (`src/lib/sample-course/`). Until a bundle is exported here, this README is the
only file and the offer stays hidden.

The folder is in the repository and the web app's image copies it (`Dockerfile`, runner stage), so the bundle ships with
the code that reads it. The repository is public, so the material must be licensed for redistribution with credit
(CC BY or CC BY-SA; never NC or ND), and the credit in `manifest.json` names its source, authors, licence and what was
changed.

Export it once from a course the real pipeline made (the batch run):

    npx tsx scripts/export-sample-course.ts --project <course id> --id <bundle id> --credit credit.json

It writes `manifest.json`, `course.json` and `files/` here, next to this README.
