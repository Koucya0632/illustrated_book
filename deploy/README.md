# Production deploy

Production runs on Cloud Run (`tuji-web`, project `tuji-web-prod`, region `asia-northeast1`).
`tuji.nexflow.team` maps to it through a Cloud Run domain mapping. In Cloudflare the record is
a proxied CNAME to `ghs.googlehosted.com`. Configuration rules set SSL to Full for this host
(Full, not Strict, so a missed Google certificate renewal does not take the site down) and turn
off Browser Integrity Check for `/api/`. Two WAF custom rules block the 2026-11-19 crawler on
non-`/api` paths. Bot Fight Mode must stay off, because it challenges the apps' API calls.
The "Remove visitor IP headers" transform must stay off too: rate limits read the visitor from
`CF-Connecting-IP` (`lib/http/client-ip.ts`), and without it everyone shares Cloudflare's addresses.

Every push to `main` runs `.github/workflows/deploy-cloud-run.yml`. Cloud Build builds the
image from `Dockerfile`, which runs `scripts/migrate.ts` against production before
`next build`, the same order Vercel's production build used. The workflow then deploys the
image and sets `VERCEL_GIT_COMMIT_SHA` to the pushed commit.

A deploy only creates a revision. Where traffic goes is a separate service setting, and it must
follow the latest revision (`gcloud run services update-traffic … --to-latest`). From 2026-11-28
to 12-02 it was pinned to a revision deployed by hand, and every deploy from `main` went green
while serving 0%. The workflow's `deploy/check-serving.mjs` step now fails the deploy when the
new revision is not serving all traffic or traffic is pinned. To test a revision before it
serves, give it a tag instead of pinning: `--set-tags=candidate=<revision>` serves it at
`https://candidate---tuji-web-mz5af2jpqq-an.a.run.app` with 0% of traffic; remove the tag
afterwards with `--remove-tags=candidate`.

## Environment variables live in two places

- Runtime values are set on the Cloud Run service. Change one with
  `gcloud run services update tuji-web --region=asia-northeast1 --update-env-vars=KEY=value`.
- Build values are the `build-env` secret in Secret Manager. It is a shell file of
  `export KEY='value'` lines. The build needs `DATABASE_URL` for migrate and for pages
  prerendered from the database, such as the sitemap, plus the `NEXT_PUBLIC_*` values.

A new or changed variable usually belongs in both. Add a secret version with
`gcloud secrets versions add build-env --data-file=<file>`.

The `VERCEL_ENV`, `VERCEL_URL` and `VERCEL_GIT_COMMIT_SHA` names are kept because code reads them.

## Service settings

A deploy only swaps the image, so these live on the service and survive deploys. Recreating the
service must set them again.

- 1 vCPU, 1 GiB, concurrency 80, max 10 instances, startup CPU boost.
- Request timeout 150 s. AI 語法 can take about 120 s and the iOS app waits 130 s. Next's
  `maxDuration` exports do nothing on Cloud Run.
- Liveness probe: `GET /api/health` on port 8080, every 30 s, 5 s timeout, 3 failures. The route
  runs `SELECT 1` through the shared postgres pool with a 3 s limit. On 2026-11-24 one instance's
  pool filled with queries that never returned and its DB routes hung for two hours; the probe
  now restarts such an instance.

```
gcloud run services update tuji-web --region=asia-northeast1 --timeout=150 \
  --liveness-probe=httpGet.path=/api/health,httpGet.port=8080,initialDelaySeconds=10,periodSeconds=30,timeoutSeconds=5,failureThreshold=3
```

## Scheduled jobs

Cloud Scheduler calls the daily crons with `Authorization: Bearer $CRON_SECRET`. The jobs are
`cron-partman`, `cron-atlas-cleanup` and `cron-play-voided`, scheduled in UTC.

## The Vercel project

The Vercel project only proxies `everyday-english-picture-dictionary.vercel.app` to
`tuji.nexflow.team`. Shipped iOS and Android builds call that host. It has no Git connection
and runs no functions. Delete it once no supported app version calls the vercel.app host.

## Manual deploy

`deploy/cloud-run.sh <image> <env-vars.yaml>` redeploys with the full service configuration.
