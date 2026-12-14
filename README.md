# Aletheia

Aletheia is a claim-level news credibility desk. Paste an article or give it a URL. It splits the piece into sentences and claims, labels each one, and explains the label. Checkable claims are compared with live web search when a search key is set. The page then shows a 0–100 credibility score, the sub-scores that went into it, and one sentence on why the article holds up or does not.

Labels: **True**, **False**, **Misleading**, **Unverifiable**, **Not checked**, **Opinion**, **Personal**, **Rhetorical**.

The interface is English and Greek. A language toggle translates the whole UI, and explanations come back in the language you selected. The article language is detected separately. A quotation inside an explanation stays in the evidence language and is not translated.

A URL is cited only when that page was returned by search for that claim and was not marked irrelevant. If the evidence is thin, the claim stays **Unverifiable**.

## Pipeline

1. **Extract.** With `FIRECRAWL_API_KEY`, the URL goes to Firecrawl scrape (markdown, main content). Title, source domain, and date come from the scrape metadata when the page exposes them. Pasted text is used as-is. A short first line followed by a blank line is treated as the title. If the scrape fails or comes back empty, the worker fetches the page itself. The same direct read is the only URL path when the Firecrawl key is missing: `meta.extraction` is `direct` when a key was set and the scrape failed, and `local` when there was no key. The direct read keeps at most 4 MB of HTML (`LIMITS.maxPageBytes` in `backend/src/limits.ts`), follows at most four redirects, and uses a 14-second timeout. A longer page is truncated, not rejected. If that read also fails and `TAVILY_API_KEY` is set, Tavily Extract (`extract_depth` basic) is the last try. A deadline or a spent subrequest budget stops the chain. Otherwise the reader is asked to paste the text. `meta.extraction` is `firecrawl`, `direct`, `local`, or `tavily`.
2. **Segment and classify.** Up to 24 sentences are kept (`LIMITS.maxSegments`). The model marks each as checkable, mixed, opinion, personal, or rhetorical, with a 4096-token budget. That label wins unless a precise local pattern applies: a calendar aside, a private anecdote, a first-person judgement, or an insult. An award, a conviction, a death, or an action by police or a court stays checkable even when the sentence names an age. When the two labels differ, the worker logs the model label, the local label, and which one was kept, without the sentence text. If the model’s excerpts do not line up, Aletheia falls back to a deterministic sentence split.
3. **Retrieve evidence.** At most 12 searches run per article (`LIMITS.maxSearches`). Checkable claims get a short query that keeps the main named entity and any number. Building those queries is another model call, also at 4096 tokens. The consistency check later uses 2048. The verifier uses the default of 8192. A Greek claim, or a Greek article, is searched in Greek. Firecrawl search returns the pages with highlights on, so the description is a passage from the page. Result URLs are not scraped again. The search cache key includes the pipeline version. If Firecrawl fails with 402, 401, 429, 5xx, or a timeout, or is already marked unavailable, and `TAVILY_API_KEY` is set, the same query goes to Tavily Search (`search_depth: basic`, `max_results` 5, `topic: news`, `include_raw_content: true`). The verifier still sees a short snippet. A longer slice of the raw page is kept only when the snippet is under 40 characters or misses a figure in the claim, and only for the first two hits. A Tavily 432, 402, or 429 stops further Tavily calls for that request. When the fallback succeeds, `searchStatus` stays `ok` with `provider: "tavily"`. Each fresh Tavily search or extract charges 1 credit, refunded if the call never reaches Tavily. The daily cap is 120 and the monthly cap is 950. A page is cited only when it shares a distinctive word or a named entity with the claim and the verifier did not mark it irrelevant. A calendar aside is rhetorical and is not searched. A personal anecdote or a first-person quotation is labelled a personal account, is not searched, and counts toward neither the opinion share nor the coverage total. A claim whose only pages are the article or copies of it is left out of the coverage total. Evidence published more than 180 days before the event the claim is about is marked stale and is not treated as proof of a later event.
4. **Verify.** The model judges the core claim against the retrieved snippets and the surrounding paragraph. That call uses the default completion budget of 8192 tokens, sent as `max_completion_tokens` (retried as `max_tokens` if the API rejects the newer field). Citations that were not in the search results are dropped. A firm label needs an independent source: not the article itself, the same newsroom on another country domain, a wire reprint, a social repost, or a low-credibility page. **False** is kept only when the explanation quotes a span, at least 12 characters after normalisation, that is copied from a cited page’s title or snippet, shares the claim’s predicate, and conflicts on the same unit or negates that predicate. A different year contradicts only when the years themselves differ and no other figure does. A different person, plant, or event, a missing detail, or a later event does not make a claim False: the label is downgraded to Unverifiable. A value judgement is Opinion and is not scored as True. When search returns nothing, a stable fact that does not look like news or a figure may keep a low-confidence model label (at most 0.55), shown as model knowledge and left out of the score. “Looks like news or a figure” means a year from 2015 through 2029, a `%`, `€`, `$`, or `£`, or any other number (`looksLikeNewsOrFigure` in `shared/citations.ts`). It is not a separate clock for how new the story is. If search or the model call fails, the claim stays unverified and the result says the check failed.
5. **Score.** The gauge is computed in code from the labels. A second model call, with a 2048-token budget, looks only for contradictions where both sentences are about the same entity at the same time and cannot both be true. It has to quote both sentences. Unknown ids, and pairs the model is unsure about, are ignored. One confirmed contradiction lowers logical consistency by 15 points, and further contradictions cannot lower it by more than 30. A check that times out or fails is left blank, not scored as 100.

If neither `FIRECRAWL_API_KEY` nor `TAVILY_API_KEY` is set, search is skipped. The page shows **Search was off for this analysis. Verdicts are not backed by live sources.** Any False label becomes Unverifiable. A True or Misleading label that looks like news or a figure, by the rule above, also becomes Unverifiable. Other labels may stay, with no URLs and confidence at most 0.55, marked model knowledge. The overall score is capped at 68 and sourcing at 30. `TAVILY_API_KEY` alone is enough to search and to extract a page the direct fetch could not read.

Every outbound call shares one counter capped at 32 subrequests. The whole analysis, including a partial result, has a 60-second deadline (`LIMITS.analysisDeadlineMs`). Evidence search stops after 36 seconds so verification can still finish. Each outbound fetch times out at 14 seconds. The stream sends a keepalive comment every 10 seconds. If the browser receives no bytes, including those pings, for 45 seconds, it shows an error and a retry button. After the 60-second deadline the worker waits 1.5 seconds for a late partial result, then sends an error and closes.

A fresh isolate may spend 10 Firecrawl calls at once, then refills at about 10 a minute. A 429 is retried once, using `Retry-After` and never waiting more than 8 seconds. That bucket lives in the isolate. Calls inside one analysis share a queue. Visitor quotas are separate and live in Durable Objects, described under Limits.

## Score

Weights in `shared/score.ts`:

| Part | Weight |
| --- | --- |
| Factual accuracy | 72% |
| Sourcing | 16% |
| Logical consistency | 12% |

Tone is shown next to the gauge and is not part of the number. When the consistency check does not finish, its weight is dropped and the other two are rescaled.

True counts as 100, Misleading as 35, False as 0, weighted by confidence and by how important the claim is. A headline or lede claim weighs at least as much as six ordinary sentences. Claims that stay unverified, including ones labelled **Not checked** past the 12-search cap, stay in the denominator as unknown and pull factual accuracy toward 50. Sourcing counts only claims that were confirmed or refuted (True, False, or Misleading with a relevant source). A citation on an Unverifiable claim does not count.

**Bands** (`shared/scoreBand.ts`, same cuts as the gauge): under 45 is **Low**, under 75 is **Mixed**, otherwise **High**. A missing number is **Cannot assess**. **Provisional** is its own state: a faded number, not High, Mixed, or Low, and not called reliable.

**Provisional** when search is on and any of these is true: `searchStatus` is not `ok`, fewer than 40% of the coverage claims are confirmed or refuted (`PROVISIONAL_COVERAGE` is 0.4), or a material claim was left unchecked. The 40% test uses confirmed-or-refuted claims. An Unverifiable citation does not clear it. The factual and sourcing figures are hidden. The overall is blended toward 50: the blend keeps 62% of the gap from 50, plus another 38% of that gap times the verified share. Search that never ran is not marked provisional; it uses the 68 cap above.

**Cannot assess** when search is on and either no checkable claim is confirmed or refuted, or a headline or lede claim has no such source. The gauge shows no number. That result is not also marked provisional.

Any sourced False keeps the score at 74 or below. A sourced False on a headline or lede claim caps it at 44. Any Not checked claim keeps the number provisional and at 70 or below. When the run was not cut short and at least four claims are in the pool, coverage under 25% caps the score at 70. Claims the run could not finish stay out of that ratio, unless one of them is a headline or lede claim, which blocks a number. The result is marked degraded. Each sourced False subtracts 14 and each sourced Misleading subtracts 6, up to 36 points. A True or Misleading label kept from model knowledge does not move the score. If unknown claims are at least 25% of the weighted pool, the score stays at 74 or below.

A piece that is only opinion or rhetoric is capped at 64. A column is capped at 65 when opinion passages are a strict majority of the checkable, unverifiable, opinion, and rhetorical passages. Personal accounts are not in that share. A Greek news byline such as «Γράφει ο» is not an opinion kicker. Known satire outlets on the list in `shared/reputation.ts` are capped at 25. Satire that is not on that list is capped at 42. A listed low-credibility outlet is capped at 44. Those sentences apply only when the article’s domain is on the hand-maintained list. Pasted text has no domain, so it never receives that sentence. Substack is excluded as evidence and does not by itself cap a score.

## On the page

A True, False, Misleading, or Unverifiable claim with no cited source is tagged **Unsourced**. Opinion, personal, rhetorical, and Not checked claims are not.

When search was off, the report banner says search was off and the verdicts are not backed by live sources. When search is unavailable, the banner names the outage (credits, rejection, rate limit, or an upstream error). A degraded search that still returned something does not use that banner.

Every finished result carries `analyzedAt`. The report and the share text show it in UTC, for example `Checked 14 Dec 2026, 14:05 UTC`. A cache hit says `Cached result · checked …`. A hit with no timestamp still says it is cached.

Google Analytics and the Ko-fi widget load only after the visitor chooses Accept. Decline loads neither. Advertising consent stays denied even after Accept. The analytics hit drops the query string, so the article URL is not sent.

## Cache

A finished analysis is stored for 24 hours. A run that was cut short, marked provisional, whose consistency check did not finish, or whose search was degraded is stored for 5 minutes. A run whose search is unavailable or out of credits is not stored. An older cut-short report that has no `analyzedAt` is not served again. The cache key includes `PIPELINE_VERSION` (currently `21` in `backend/src/version.ts`), so a logic change does not reuse an old verdict. The same version is part of the scrape, search, and verification keys.

`"refresh": true` on `POST /api/analyze` skips the stored report and runs again, through the same visitor and credit limits. A finished report cannot be refreshed until an hour after `analyzedAt`.

Stored rows, including pasted article text, expire inside the `PipelineCache` Durable Object. Each get or put may delete expired rows, at most 24 per pass and at most once a minute on that isolate. Rows with no expiry are left alone. Cleanup rides ordinary requests. There is no extra cron for it.

## Layout

```
index.html              static site entry
src/                    dashboard (Vite + TypeScript)
src/config.ts           backend URL — edit this before a Pages build
shared/                 scoring, citations, highlighting, JSON parsing
backend/                Cloudflare Worker
.github/workflows/      tests and GitHub Pages
```

The Worker calls an OpenAI-compatible chat API. `OPENAI_BASE_URL` defaults to `https://api.reflection.ai/openai/v1` and `OPENAI_MODEL` defaults to `Beam-501B-A23B` when unset. The key is the `OPENAI_API_KEY` secret.

## Run it locally

CI installs Node.js 22 (`.github/workflows/test.yml`).

```bash
npm install
npm install --prefix backend
```

Frontend, from the repo root:

```bash
npm run dev
```

Open `http://localhost:5173`. **Sample report** loads a fixture analysis with no API keys.

Worker, from `backend/`:

```bash
cp .dev.vars.example .dev.vars
# put real keys in .dev.vars — that file is gitignored
npx wrangler dev
```

`src/config.ts` already points at the deployed worker. For local `wrangler dev`, change `BACKEND_URL` to `http://127.0.0.1:8787` and rebuild.

A meetup checklist is in [DEMO.md](DEMO.md). Pre-warm is the only step that spends search credits, and it is marked.

## Secrets

From `backend/`, log in once with `npx wrangler login`, then `npx wrangler secret put <NAME>`. Never commit these. Do not put them in `wrangler.toml` or in the frontend. Names only:

| Name | Required | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | yes | Bearer token for the chat completions API |
| `FIRECRAWL_API_KEY` | no | Firecrawl key for search and for scraping article URLs |
| `TAVILY_API_KEY` | no | Fallback search when Firecrawl fails, and Extract when scrape and the direct fetch both fail |
| `HEALTH_PROBE_SECRET` | no | Enables `GET /api/health?probe=1`. Absent, that route is 404 |
| `X_API_KEY` | no | X app consumer key, for the mention bot |
| `X_API_SECRET` | no | X app consumer secret |
| `X_ACCESS_TOKEN` | no | Access token for the bot account |
| `X_ACCESS_SECRET` | no | Access token secret |
| `X_BOT_ENABLED` | no | The exact string `true` turns the mention cron on. Anything else, including absent, keeps it off |
| `X_BOT_DAILY_CAP` | no | Fresh analyses the bot may start per UTC day. Absent, blank, or not a non-negative integer is 0 |

## Worker variables

Set in `backend/wrangler.toml`. These are not secrets.

| Variable | Default | Read by |
| --- | --- | --- |
| `OPENAI_BASE_URL` | `https://api.reflection.ai/openai/v1` | chat client |
| `OPENAI_MODEL` | `Beam-501B-A23B` | chat client |
| `ALLOWED_ORIGINS` | `https://hellenicdev.eu`, `https://www.hellenicdev.eu`, `https://hellenicdev.github.io`, plus localhost ports 5173, 4173, and 8787 on both `localhost` and `127.0.0.1` | CORS |
| `TAVILY_DAILY_CREDITS` | `120` | credit ledger |
| `TAVILY_MONTHLY_CREDITS` | `950` | credit ledger |
| `X_BOT_USER_ID` | bot account id | mention cron |
| `X_BOT_HANDLE` | `aletheia_bot` | mention cron |
| `X_BOT_PER_USER_DAILY` | `3` | mention cron |
| `X_BOT_MAX_REPLIES_DAILY` | `30` | mention cron |

`RATE_LIMIT_PER_IP` (`30`) and `RATE_LIMIT_WINDOW_SEC` (`600`) are also in `wrangler.toml` and are parsed into config. The request path does not read them. The counters that apply are the Durable Object limits below.

Deploy:

```bash
cd backend
npx wrangler deploy
```

The command prints the worker URL, something like `https://aletheia.<account>.workers.dev`.

## Point the site at the worker

`src/config.ts` is the only place the static site learns the worker URL:

```ts
export const BACKEND_URL = "https://aletheia.hellenicdev.workers.dev";
```

For local `wrangler dev`, change that one line to `http://127.0.0.1:8787` and rebuild. The Pages workflow does not inject this value.

## GitHub Pages

The site is a static Vite build, served at `https://hellenicdev.eu/aletheia/` and at `https://hellenicdev.github.io/aletheia/`. The workflow sets `PAGES_BASE=/aletheia/`.

1. On GitHub, open **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.
3. Merge to `main`. `.github/workflows/pages.yml` builds `dist/` and deploys it.

CORS uses the origin only, with no path. A request whose `Origin` is not on `ALLOWED_ORIGINS` is rejected. If the repository name changes, update `PAGES_BASE` in the workflow to `/<repo>/`.

## Diagnosing a live worker

`GET /api/health` reports whether the secrets are present. It does not call the providers. It also reports `limiter` (`durable-object` or `missing`), `bindings.ipLimiter`, `bindings.tavilyCredits`, `bindings.pipelineCache`, and `pipelineVersion`. None of those fields contain a secret.

`GET /api/health?probe=1` is off until the secret `HEALTH_PROBE_SECRET` is set. It is not a `[vars]` entry. Send that secret in the `X-Aletheia-Probe` header. A missing secret answers 404. A wrong or missing header answers 401. Neither calls a provider.

An authenticated probe makes one chat completion (4096 tokens), one Firecrawl search, and, when `TAVILY_API_KEY` is set, one Tavily search (`eiffel tower`, one result, topic `general`, no raw content). That Tavily search charges one credit, and the probe takes a visitor slot on the same per-IP and site-wide gates. The result is memoised for 60 seconds. Overlapping probes in one isolate share a single run. `probe.llm` is `{ ok, status }` plus `finishReason`, `field`, and a `preview` of the first 300 characters of the raw model text (secrets removed). `probe.firecrawl` and `probe.tavily` are each `{ ok, status }` or `{ ok: false, status, error }`. A missing Tavily key is reported on `probe.tavily` and does not by itself fail the probe when Firecrawl is up. A Firecrawl or Tavily 402 or 432 is `reason: out_of_credits`. The overall `ok` flag is true when the model is up and at least one search provider is up. `probe.limiter` is a read-only Durable Object ping.

A finished analysis also puts failure lines on `meta.warnings` when a model or search call fails and the audit continues without it. Opinion and rhetorical sentences are not relabelled Unverifiable because search failed.

## Limits

- Article text: 40 to 12,000 characters. Request body: 80 KB. Article URLs: public `http` or `https` only, at most 2,000 characters. Local, private, and link-local addresses are refused before any fetch.
- Direct page read: at most 4 MB, at most four redirects, after a failed or empty Firecrawl scrape and also when the Firecrawl key is absent.
- 24 claims kept per article, 12 live searches, 32 subrequests.
- Four analyses may be in flight on one isolate. That counter resets when the isolate recycles.
- Visitor quotas live in Durable Objects, not in the isolate. Per IP: 3 analyses per 10 minutes, 15 per 24 hours, and one in flight (the lock expires after 90 seconds). An edge binding also allows 3 requests per 60 seconds per IP. Across the site: 6 fresh analyses per minute and 2 in flight. Cache hits do not take these slots.
- Tavily: 1 credit per fresh search or extract, 120 per UTC day, 950 per calendar month. The X bot, on a cache miss, reserves 12 credits up front for that analysis.

## Tests

```bash
npm test
npm run typecheck
npm test --prefix backend
npm run typecheck --prefix backend
```

Frontend tests cover scoring inputs via the sample report, highlighting, and the English/Greek string table. Worker tests cover extraction, Firecrawl search and scrape parsing, SSRF checks, rate limiting, JSON retries, citation filtering, and a full analysis with the model and Firecrawl HTTP calls mocked. No live API key is required.

## X mention bot

A cron every two minutes can reply when someone mentions the bot and the post contains an article link. It stays off unless `X_BOT_ENABLED` is exactly `true` and the four X credentials, `X_BOT_USER_ID`, and `X_BOT_HANDLE` are all non-empty. Otherwise the cron returns immediately and does not call the X API.

The bot uses the same analysis pipeline and the same URL cache as the site. A cache hit does not spend search credits. A fresh analysis reserves 12 Tavily credits and is also limited by `X_BOT_DAILY_CAP`. If that secret is absent, blank, or not a non-negative integer, the cap is 0 and a cache miss stays silent. Replies are capped per person (`X_BOT_PER_USER_DAILY`, default 3) and per day (`X_BOT_MAX_REPLIES_DAILY`, default 30). Greek posts use the `/el` cache key and link to `/aletheia/el/?url=`.

State (the mention cursor, reply ids, per-user counts, and any older denylist) is stored on the existing `TavilyCredits` Durable Object under `xbot`. Opted-out account ids live under `xbot_optout`. There is no new Durable Object class.

A mention whose text is only `stop`, `unsubscribe`, or `σταμάτα` — after @mentions, links, and whitespace are removed, ignoring case — opts that account out and is confirmed once. `start` removes the id. Opted-out accounts are skipped before a reply, an analysis, or any credit use.

A normal reply is one post: the same band as the site (High, Mixed, Low, Provisional, or Cannot assess — a provisional or cannot-assess result is not called reliable), a short count of verdicts with no article text, the full report link, a HellenicDev credit, a Ko-fi link, and `AI bot · reply stop to opt out`. @mentions and other links are stripped. A URL still counts as 23 characters.

A failed analysis is tried at most twice (`X_BOT_MAX_ANALYSIS_ATTEMPTS`). The next try waits 10 minutes (`X_BOT_FAILURE_BACKOFF_MS`). After the second failure the mention is marked failed and is not charged again. Once a cursor exists, each cron walks up to 5 pages of mentions (`X_BOT_MAX_MENTION_PAGES`), 10 posts per page, and saves the next pagination token until that walk reaches the cursor. `stop` on any fetched page is applied before analysis. The first run, with no cursor, reads a single page. Overlapping cron runs take a lease on `xbot_lock` so they cannot both reply.

`X_BOT_ENABLED` and `X_BOT_DAILY_CAP` are secrets, not `[vars]`. A value in `wrangler.toml` would be uploaded on every Git deploy. A shared report link `?url=` only displays a result that is already cached. Otherwise the URL is filled in and waits for a click.

## Honesty limits

Search snippets are short. A supported label means those snippets agree with the claim, not that every fact in the world was checked. Opinion and rhetorical passages are not “false”. They are not factual claims. When search is off, treat every factual label as unverified model knowledge, and treat a number, a currency amount, or a year from 2015 onward as Unverifiable.
