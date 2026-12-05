// Railway project for Margins: the Next.js app (web), the Python AI service (ai), Postgres
// with pgvector, and a bucket for uploaded materials. `railway config plan` previews changes to
// the live project and `railway config apply` makes them; see docs/deployment/RAILWAY.md.
import { bucket, defineRailway, github, postgres, preserve, project, ref, service, volume } from "railway/iac";

export default defineRailway(() => {
  const Postgres = postgres("Postgres", { region: "us-west2" });
  Postgres.networking = { privateNetworkEndpoint: "postgres" };
  const postgresVolume = volume("postgres-volume", {
    alerts: { usage: { "100": {}, "80": {}, "95": {} } },
    allowOnlineResize: true,
    region: "us-west2",
    sizeMB: 5000,
  });
  const uploads = bucket("uploads", { region: "sjc" });

  // Both services read and write materials in the bucket.
  const s3 = {
    S3_BUCKET: ref(uploads, "BUCKET"),
    S3_ENDPOINT: ref(uploads, "ENDPOINT"),
    S3_REGION: ref(uploads, "REGION"),
    S3_ACCESS_KEY_ID: ref(uploads, "ACCESS_KEY_ID"),
    S3_SECRET_ACCESS_KEY: ref(uploads, "SECRET_ACCESS_KEY"),
  };
  // Deploy every service from GitHub on every push to main, after CI passes. No watch paths: they judge each push by
  // its own diff, so a service whose deploy a failed CI run skipped stayed behind until its own folder changed again
  // (ai ran old code beside a new web on 2026-12-03). web and ai are one release (ai waits for web's migration, web
  // calls ai), so they always deploy together. Needs the Railway GitHub app installed for this repository; until
  // then deploy with `railway up` (see docs/deployment/RAILWAY.md).
  // Stated as a pattern for every file, not left out: leaving it out (or an empty list) does not clear watch paths a
  // service already has, so the old folder patterns stayed in force after PR 104. `**` (the catch-all in Railway's
  // own watch-path examples), not `/**`: with `/**` Railway skipped PR 105's merge as "No changes to watched files".
  const EVERY_FILE = ["**"];
  // Every service builds from the repository root, its Dockerfile named by path. A service with a root directory is
  // only deployed by pushes that change that folder, whatever its watch paths say: with `**` and root directories,
  // PR 107's merge (ai-service only) deployed ai and skipped web and backup as "No changes to watched files". The
  // root is stated, not left out, for the same reason as the watch paths.
  const REPO_ROOT = "/";
  // The prompt areas on the audited (v2) prompts. Empty: ingest and voice are the areas left to switch, and they
  // stay on v1 until theirs pass. Both services get the same value so their `prompts_v2 areas=` start lines match.
  const PROMPTS_V2 = "";
  const AUTO_DEPLOY_FROM_GITHUB = true;
  const fromGithub = () =>
    AUTO_DEPLOY_FROM_GITHUB
      ? { source: github("harishm17/margins", { branch: "main", rootDirectory: REPO_ROOT, checkSuites: true }) }
      : {};
  // Public site address (custom domain on the web service; www redirects here).
  const SITE_URL = "https://studymargins.com";
  // The web app reaches the AI service over the private network only.
  const aiServiceUrl = "http://${{ai.RAILWAY_PRIVATE_DOMAIN}}:8000";

  const ai = service("ai", {
    ...fromGithub(),
    build: { builder: "DOCKERFILE", dockerfilePath: "ai-service/Dockerfile", watchPatterns: EVERY_FILE },
    // /health stays 503 until the web app's deploy has applied the migration this code needs (app/db/schema_version.py).
    // Both services deploy on the same push and the web build plus `prisma migrate deploy` takes several minutes, so
    // the wait is longer than that.
    healthcheck: "/health",
    healthcheckTimeout: 900,
    replicas: { "us-west2": 1 },
    env: {
      ENVIRONMENT: "production",
      LLM_PROVIDER: "anthropic",
      PROMPTS_V2,
      // On since the workflow suite's real-model run of 2026-11-10 (docs/design/DECISIONS.md, "Checkpoint 1").
      // scripts/workflows.sh runs the suite with the same values. Remove a line to switch that behaviour off.
      SUPPORT_REFILL: "true",
      LEAK_WORD_FORMS_TO_JUDGE: "true",
      ANTHROPIC_API_KEY: preserve(),
      AI_INTERNAL_TOKEN: preserve(),
      // Watchdog alerts (app/services/watchdog.py) go to the ntfy topic on Harish's phone; docs/deployment/RAILWAY.md
      // lists what each alert means. The nightly backup's age is checked from the first run on.
      OPS_ALERT_WEBHOOK_URL: preserve(),
      BACKUPS_EXPECTED: "true",
      // The weekly sweep of bucket files no material points to only reports while this is "true". Turn it off after
      // a few reports (docs/deployment/RAILWAY.md, "orphaned files") look right.
      STORAGE_SWEEP_DRY_RUN: "true",
      // On a deploy Railway sends SIGTERM. Open requests get uvicorn's graceful window (JOB_SHUTDOWN_GRACE_SECONDS, 20,
      // start.sh), then running jobs get the same 20 to finish before they are cancelled and their leases released. Keep
      // the drain time longer than both together plus the pool close, or the kill comes before the leases are released.
      RAILWAY_DEPLOYMENT_DRAINING_SECONDS: "50",
      DATABASE_URL: Postgres.env.DATABASE_URL,
      PORT: "8000",
      AI_SERVICE_URL: aiServiceUrl,
      FRONTEND_URL: SITE_URL,
      ...s3,
    },
  });

  const web = service("web", {
    ...fromGithub(),
    build: { builder: "DOCKERFILE", dockerfilePath: "frontend/Dockerfile", watchPatterns: EVERY_FILE },
    // Apply database migrations before the new version takes traffic.
    preDeploy: ["prisma migrate deploy"],
    healthcheck: "/login",
    healthcheckTimeout: 120,
    replicas: { "us-west2": 1 },
    env: {
      ENVIRONMENT: "production",
      NEXTAUTH_SECRET: preserve(),
      // Keys the one-way account key behind the daily allowance and voice minutes (src/lib/account/spend-key.ts).
      // Set it once and never rotate it: a new value makes every returning student look like a new one.
      SPEND_KEY_SECRET: preserve(),
      NEXTAUTH_URL: SITE_URL,
      PROMPTS_V2,
      // Voice teach-back: the app says the reply it builds from the grader's result, the grader's own questions
      // included, with no coach-model call for that turn (docs/design/DECISIONS.md, "Redesign step 1"). Remove the line to go back to the coach model wording every turn.
      VOICE_GRADER_LED: "true",
      // Google sign-in (OAuth client "Margins web" in the Google Cloud project "studybuddy").
      GOOGLE_OAUTH_CLIENT_ID: preserve(),
      GOOGLE_OAUTH_CLIENT_SECRET: preserve(),
      // Cloud speech recognition for voice practice: Deepgram first, AssemblyAI if it cannot. The browser gets
      // short-lived tokens, never the keys.
      DEEPGRAM_API_KEY: preserve(),
      ASSEMBLYAI_API_KEY: preserve(),
      DATABASE_URL: Postgres.env.DATABASE_URL,
      PORT: "3000",
      AI_SERVICE_URL: aiServiceUrl,
      AI_INTERNAL_TOKEN: "${{ai.AI_INTERNAL_TOKEN}}",
      ...s3,
    },
  });

  // Nightly encrypted backup of the database and the uploads bucket to Cloudflare R2 (backup/backup.sh; restore and
  // drill in docs/deployment/RESTORE.md). 10:30 UTC is 2:30 or 3:30 at night in California.
  const backup = service("backup", {
    ...fromGithub(),
    build: { builder: "DOCKERFILE", dockerfilePath: "backup/Dockerfile", watchPatterns: EVERY_FILE },
    deploy: { cronSchedule: "30 10 * * *", restartPolicyType: "NEVER" },
    replicas: { "us-west2": 1 },
    env: {
      DATABASE_URL: Postgres.env.DATABASE_URL,
      ...s3,
      R2_ENDPOINT: preserve(),
      R2_BUCKET: preserve(),
      R2_ACCESS_KEY_ID: preserve(),
      R2_SECRET_ACCESS_KEY: preserve(),
      BACKUP_PASSPHRASE: preserve(),
    },
  });

  return project("study-buddy", {
    variables: { managed: true },
    resources: [ai, web, backup, Postgres, postgresVolume, uploads],
  });
});
