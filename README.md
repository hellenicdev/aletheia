# Aletheia

Aletheia is a claim-level news credibility desk. Paste an article or give it a URL. It splits the piece into sentences and claims, labels each one, and explains the label. Checkable claims are compared with live web search results. The page then shows a 0–100 credibility score, four sub-scores, and one sentence on why the article holds up or does not.

Labels: **True**, **False**, **Misleading**, **Unverifiable**, **Not checked**, **Opinion**, **Rhetorical / emotional language**.

The interface is English and Greek. A language toggle translates the whole UI, and explanations come back in the language you selected. The article language is detected separately, so a Greek article can be explained in English and the reverse.

It does not invent sources. A URL is cited only when that page was returned by search for that claim. If the evidence is thin, the claim stays **Unverifiable**.

## Pipeline

1. **Extract.** A URL is sent to [Firecrawl](https://firecrawl.dev) scrape with markdown output and main content only. The title, source domain, and date come from the scrape metadata when the page exposes them. Pasted text is used as-is. A short first line followed by a blank line is treated as the title. If the scrape fails or comes back empty, the worker fetches the page itself. If that also fails and `TAVILY_API_KEY` is set, [Tavily](https://tavily.com) Extract (`extract_depth: basic`) is the last try. `meta.extraction` is `firecrawl`, `direct`, `local`, or `tavily`. If `FIRECRAWL_API_KEY` is missing, the worker reads a public HTML page directly and says so. With neither key, that direct read is the only URL path.
2. **Segment and classify.** The model splits the body into exact substrings and marks each as checkable, mixed, opinion, or rhetorical. That label wins unless a precise local pattern applies: a calendar aside, a private anecdote, a first-person judgement, or an insult. An award, a conviction, a death, or an action by police or a court stays checkable even when the sentence names an age. When the two labels differ, the worker logs the model label, the local label, and which one was kept, without the sentence text. Offsets are checked against the article. If the model’s excerpts do not line up, Aletheia falls back to a deterministic sentence split.
3. **Retrieve evidence.** Checkable claims get a short search query that keeps the main named entity and any number. A Greek claim, or a Greek article, is searched in Greek. Firecrawl’s search endpoint returns the pages. Highlights stay on, so each result’s description is a passage from the page about the query rather than the site’s meta description. That passage is what the verifier reads, and a figure later in a long highlight is kept. Highlights are part of the search price (2 credits per 10 results). Result URLs are not scraped. The search cache key includes the pipeline version, so a thin snippet from an older pass is not reused. If that call fails with 402, 401, 429, 5xx, or a timeout, or Firecrawl is already marked unavailable for the request, and `TAVILY_API_KEY` is set, the same query goes to Tavily Search (`search_depth: basic`, `max_results` 5, `topic: news`, raw content only when the snippet is thin and then trimmed). Results use the same evidence shape, so verification, reprint checks, and citations do not change. A Tavily 432, 402, or 429 stops further Tavily calls for that request. When the fallback succeeds, `searchStatus` stays `ok` with `provider: "tavily"` and the score is not provisional merely because Firecrawl failed. With no Tavily key, a Firecrawl failure behaves as before. Tavily returns the snippet in that same response, so those result URLs are not scraped and a Tavily search counts as one subrequest. That leaves room for all 12 selected claims inside the cap of 32. A page is cited only when it shares a distinctive word or a named entity with the claim and the verifier did not mark it irrelevant. A statistical claim still cites a page that states a rate for the same population, such as 9.8% of adults next to “4.9 million adults smoke”. A calendar aside, such as “check the calendar, it is 2026”, is rhetorical and is not searched. A personal anecdote or a first-person quotation is labelled a personal account, is not searched, and counts toward neither the opinion share nor the coverage total. A headline or standfirst on its own line is split from the next sentence before that check. A claim whose only pages are the article or copies of it is left out of the coverage total. The verdict says how many claims were confirmed or refuted, meaning True, False, or Misleading with a relevant cited source. The provisional flag uses a separate covered count: any label with a relevant independent source, Unverifiable included. The score is provisional when that share is under 40% or search is not ok, and the pull toward 50 is only partial. At most 12 searches run per article. A fresh isolate may spend one minute of Firecrawl calls at once (10), then refills at about 10 a minute, and a 429 is retried once using `Retry-After` (capped so the deadline still wins). Calls inside one analysis share a queue; another analysis does not wait on it. The per-call timer starts after that wait. A slow call is a provider timeout, not the analysis deadline, so the direct fetch and Tavily fallbacks still run. That limiter lives in the isolate: a limit shared across isolates would need a Durable Object or KV binding, which this worker does not add. Successful searches, scrapes, and per-claim verification results are cached for 24 hours, and that cache is what carries over between requests. The verification key includes a pipeline version, so a logic change does not reuse an old verdict. Claim selection is sorted by a stable key so the same article checks the same sentences. Every outbound call — Firecrawl search and scrape, Tavily search and extract, model calls, retries, and Cache API reads and writes — shares one counter capped at 32, under the free-plan limit of 50. A redirected response counts one extra hop, because the platform does not report how many redirects it followed. A direct page fetch, used when the Firecrawl scrape fails, counts the same way: one request plus each redirect hop. Keepalive comments are not fetches. If the browser receives no event, including those pings, for about 45 seconds, it shows an error and a retry button. An aborted request still ends with an error event. Model calls are reserved first. The remaining budget is spent on the most important claims. A retry is skipped when that budget is low. When it runs out, evidence gathering stops and the run finishes with whatever is already in hand. A Firecrawl 402, 401, 429, or 5xx stops further Firecrawl searches for that request. Tavily, when configured, covers those claims; otherwise the run does not wait out later search or consistency timeouts. The result then carries `searchStatus` (`ok`, `partial`, or `unavailable`, with a reason such as `out_of_credits`). A configured search is provisional when `searchStatus` is not `ok`, or when fewer than half of the coverage claims are verified. Claims cited through a successful Tavily fallback count toward that coverage, so the score stays final when the fallback covers them. A provisional gauge is grey, factual accuracy and sourcing are empty, and the overall is pulled toward a neutral prior.
4. **Verify.** The model judges the core claim against the retrieved snippets and the surrounding paragraph. The reply is validated and retried. Citations that were not in the search results are dropped. A firm label needs an independent source: not the article itself, the same newsroom on another country domain, a wire reprint, an AOL copy, a social repost, or a low-credibility page. Evidence about a different person, plant, or event cannot make a claim False. A different detail or an omission cannot either: False requires a quoted span from the cited page that states an incompatible fact about the same thing, and a False label is never kept without that span. A value judgement is labelled Opinion and is not scored as True. When search returns nothing, only a stable, well-known fact may keep a low-confidence model label. That label is shown as model knowledge and is left out of the score. If search or the model call fails, the claim stays unverified and the result says the check failed.
5. **Score.** The gauge is computed in code from the labels, not by asking the model for a number. A second model call looks only for contradictions where both sentences are about the same entity at the same time and cannot both be true. It has to quote both sentences. Unknown ids, and pairs the model is unsure about, are ignored.

If neither `FIRECRAWL_API_KEY` nor `TAVILY_API_KEY` is set, search is skipped. Factual labels are marked **model knowledge only**, recent or numeric claims are left Unverifiable, no URLs are attached, and the score is capped at 68. URL fetches fall back to a direct HTML read. `TAVILY_API_KEY` alone is enough to search and to extract a page the direct fetch could not read.

## Score

Weights in `shared/score.ts`:

| Part | Weight |
| --- | --- |
| Factual accuracy | 72% |
| Sourcing | 16% |
| Logical consistency | 12% |

Tone is shown next to the gauge and is not part of the number. When the consistency check does not finish, its weight is dropped, the other two are rescaled, and consistency is left blank rather than scored as 100.

True counts as 100, Misleading as 35, False as 0, weighted by confidence and by how important the claim is. A headline or lede claim weighs at least as much as six ordinary sentences. Claims that stay unverified, including ones labelled **Not checked** past the 12-search cap, stay in the denominator as unknown and pull factual accuracy toward 50. They are not treated as absent. Sourcing counts only claims that were confirmed or refuted. A citation on an unverifiable claim does not count, and it does not clear the provisional flag. If no checkable claim is confirmed or refuted, or a headline or lede claim has no such source, the gauge says it cannot assess and shows no number. Any sourced False keeps the score at 74 or below. A sourced False on a headline or lede claim caps it at 44. Any Not checked claim keeps a number provisional and at 70 or below. Coverage under 25% still caps the score at 70. Claims the run could not finish because the deadline or an error stopped it stay out of that ratio, unless one of them is a headline or lede claim, which blocks a number. The result is marked degraded and the verdict says how many of the selected claims could be verified. Each sourced False claim subtracts 14 and each sourced Misleading claim subtracts 6, up to 36 points. A True or Misleading label kept from model knowledge is not one of those claims and does not move the score. One confirmed contradiction lowers logical consistency by 15 points, and further contradictions cannot lower it by more than 30. A check that times out or fails is not scored as 100. A piece that is only opinion or rhetoric is capped at 64. A column is described as mostly opinion, and capped at 65, when opinion passages are a strict majority of the checkable and evaluative passages. Personal accounts are not in that share. A Greek news byline such as «Γράφει ο» is not an opinion kicker. A personal anecdote or a first-person quotation is labelled a personal account and is not searched. Only a real opinion or argument counts toward mostly opinion and the 65 cap. A public figure stating a checkable fact still is. Known satire outlets are capped at 25; other satire stays under 50. Those caps, and the sentence that an outlet has a record of unreliable claims, apply only when the article's domain is on a hand-maintained list in `shared/reputation.ts`. The lists are outlets widely documented as satire or as repeatedly publishing fabricated claims. They are not a model guess and not a live feed. Pasted text has no domain, so it never receives that sentence. A model label of "unreliable" or "satire" does not create one either. Verification results are cached for 24 hours under a key that includes the pipeline version, so a logic change does not reuse an old verdict. Claims past the search cap are described as not checked, to save search credits. Pasted text has no outlet, so the verdict says the score is not a reputation judgement.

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

You need Node.js 20 or newer.

```bash
npm install
npm install --prefix backend
```

Frontend, from the repo root:

```bash
npm run dev
```

Open `http://localhost:5173`. **Sample report** loads a fixture analysis with no API keys, so you can see the desk before the worker is configured.

Worker, from `backend/`:

```bash
cp .dev.vars.example .dev.vars
# put real keys in .dev.vars — that file is gitignored
npx wrangler dev
```

`src/config.ts` already points at `http://127.0.0.1:8787`.

A meetup checklist (health check, cache pre-warm, and what to do when a limit hits) is in [DEMO.md](DEMO.md). Pre-warm is the only step that spends search credits, and it is marked.

## Secrets

From `backend/`, log in once with `npx wrangler login`, then:

```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put FIRECRAWL_API_KEY
npx wrangler secret put TAVILY_API_KEY
```

| Name | Required | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | yes | Bearer token for the chat completions API |
| `FIRECRAWL_API_KEY` | no | Firecrawl key for search and for scraping article URLs |
| `TAVILY_API_KEY` | no | Optional fallback. Search when Firecrawl fails, and Extract when scrape and the direct fetch both fail. Omit it and the worker behaves as before |

Never commit these keys. Do not put them in `wrangler.toml` or in the frontend. Add `TAVILY_API_KEY` in the Cloudflare dashboard (Workers → Settings → Variables and secrets) or with the command above. The worker reads it as a secret; it is not a wrangler var.

## Worker variables

Set in `backend/wrangler.toml`. Change them there, or override per environment in the Cloudflare dashboard.

| Variable | Default |
| --- | --- |
| `OPENAI_BASE_URL` | `https://api.reflection.ai/openai/v1` |
| `OPENAI_MODEL` | `Beam-501B-A23B` |
| `ALLOWED_ORIGINS` | `https://hellenicdev.eu`, `https://hellenicdev.github.io`, plus localhost ports used in development |
| `RATE_LIMIT_PER_IP` | `30` |
| `RATE_LIMIT_WINDOW_SEC` | `600` |

Deploy:

```bash
cd backend
npx wrangler deploy
```

The command prints the worker URL, something like `https://aletheia.<account>.workers.dev`.

## Point the site at the worker

`src/config.ts` is the only place the static site learns the worker URL. It is set to the deployed worker:

```ts
export const BACKEND_URL = "https://aletheia.hellenicdev.workers.dev";
```

For local `wrangler dev`, change that one line to `http://127.0.0.1:8787` and rebuild. The Pages workflow does not inject this value.

## GitHub Pages

The site is a static Vite build. It is served at `https://hellenicdev.eu/aletheia/` and at `https://hellenicdev.github.io/aletheia/`. Both paths use the same base, so the workflow sets `PAGES_BASE=/aletheia/`. Asset URLs in the built `index.html` start with `/aletheia/`.

1. On GitHub, open **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.
3. Merge to `main`. `.github/workflows/pages.yml` builds `dist/` and deploys it.

The browser origins are `https://hellenicdev.eu` and `https://hellenicdev.github.io` (no path). CORS and `POST /api/analyze` use the same `ALLOWED_ORIGINS` list. Add any other origin there before you use it. A request whose `Origin` is not on that list is rejected, including an analysis from a host that was only named in the README. `http://localhost:5173` and `http://127.0.0.1:5173` stay allowed because they are on the list, not because every localhost port is.

If the repository name changes, update `PAGES_BASE` in the workflow to `/<repo>/`.

## Diagnosing a live worker

`GET /api/health` reports whether the secrets are present. It does not call the providers. It also reports `limiter` (`durable-object` or `missing`), `bindings.ipLimiter`, `bindings.tavilyCredits`, `bindings.pipelineCache`, and `pipelineVersion`. None of those fields contain a secret.

`GET /api/health?probe=1` is off until you set the worker secret `HEALTH_PROBE_SECRET` (`npx wrangler secret put HEALTH_PROBE_SECRET`). It is not a `[vars]` entry. Send it in the `X-Aletheia-Probe` header. A missing secret answers 404. A wrong or missing header answers 401. Neither calls a provider.

An authenticated probe makes one chat completion, one Firecrawl search, and, when `TAVILY_API_KEY` is set, one Tavily search (`eiffel tower`, one result, no raw content). That Tavily search charges one credit on the same ledger as an analysis, and the probe takes a visitor slot on the same per-IP and site-wide gates. The result is memoised for 60 seconds, and overlapping probes in one isolate share a single run, so a poll does not bill again. The chat budget is 4096 tokens because Beam spends tokens on reasoning before the answer. `probe.llm` is `{ ok, status }` plus `finishReason`, `field`, and a `preview` of the first 300 characters of the raw model text (secrets removed). `field` is where that text lived (`content`, `reasoning_content`, `thinking`, `reasoning`, or `refusal`). Analysis calls use the same parser with an 8192-token budget sent as `max_completion_tokens`. `probe.firecrawl` and `probe.tavily` are each `{ ok, status }` or `{ ok: false, status, error }`. A missing Tavily key is reported on `probe.tavily` and does not by itself fail the probe when Firecrawl is up. A Firecrawl or Tavily 402 or 432 is `reason: out_of_credits`. The overall `ok` flag is true when the model is up and at least one search provider is up. `probe.limiter` is a read-only Durable Object ping: `{ ok: true }` or `{ ok: false, error }`. Failures are also written with `console.error` for `wrangler tail`.

A finished analysis also puts those lines on `meta.warnings` when a model or search call fails and the audit continues without it. Opinion and rhetorical sentences are not relabelled Unverifiable because search failed.

`OPENAI_MODEL` is sent as configured. The default in `wrangler.toml` is `Beam-501B-A23B`. Reflection's chat docs currently show `Beam-1.0-501B-A23B`. If the probe's llm error is HTTP 400, the body says whether that id was rejected.

## Cached reports

A finished analysis is stored for 24 hours. A run that was cut short, marked provisional, or whose consistency check did not finish is stored for 5 minutes. An older cut-short report that has no `analyzedAt` is not served again. The report and the share text include that time when it is present.

`"refresh": true` on `POST /api/analyze` skips the stored report and runs again, through the same visitor and credit limits. A finished report cannot be refreshed until an hour after `analyzedAt`, so a loop cannot spend a search credit on a result that is already complete.

## Limits

- Article text: 40 to 12,000 characters.
- Request body: 80 KB.
- Article URLs: public `http`/`https` only. Local, private, and link-local addresses are refused before anything is sent to Firecrawl. The direct fallback, used only when the Firecrawl key is absent, reads at most 1 MB of HTML and follows four redirects.
- 20 claims audited per article, 8 live searches, 4 analyses in flight on a worker isolate.
- 30 analyses per IP per 10 minutes. The counter lives in the isolate, so it resets when the isolate recycles. It is a basic guard, not a global quota.

## Tests

```bash
npm test
npm run typecheck
npm test --prefix backend
npm run typecheck --prefix backend
```

Frontend tests cover scoring inputs via the sample report, highlighting, and the English/Greek string table. Worker tests cover extraction, Firecrawl search and scrape parsing, SSRF checks, rate limiting, JSON retries, citation filtering, and a full analysis with the model and Firecrawl HTTP calls mocked. No live API key is required.

## How a live score behaves

Extraction prefers the article body (AP, WordPress, the Onion, BBC, the Guardian, Kathimerini, and ERT) over a longer menu-heavy markdown dump, then strips menus, cookie and newsletter banners when the line is short navigation in English or Greek (a sentence that merely starts with “World” or “Share”, or reports a privacy fine, is kept), tag-manager copy, datelines, photo credits, reference lists, and repeated lines before the 12,000-character cap. If the Firecrawl scrape fails or comes back empty, the worker fetches the URL itself with a browser User-Agent, follows redirects, and extracts the article from the HTML. When that also fails and `TAVILY_API_KEY` is set, Tavily Extract runs once. When that also fails, the reader is asked to paste the article text. The result records whether the text came from Firecrawl, the direct fetch, or Tavily. A finished result can show which search provider was used (`Search: Tavily` or `Search: Firecrawl`) inside the collapsed “How a score is built” details. The page shows that text while the audit runs. Sentences are split in code, including a standfirst that has no period of its own. True requires the cited page to support the claim's specific quantity or material condition, while a rate for the same population can still support a count. Fragments under about 25 characters, and other boilerplate, are left out of the score. The model only classifies the remaining sentences, and up to 12 searches go to the most specific claims. Coverage is measured on those selected claims. Coverage under 25% caps the overall score at 70. Each Firecrawl scrape and search, including the opening page fetch and any wait for the rate limiter, carries an abort timeout. A keepalive interval and a deadline, both armed before the page is fetched, race the whole pipeline: at about 140 seconds the stream always sends a partial result or an error and then closes, even if a fetch never returns. The segmentation call has its own 45-second abort timeout. A True label needs a source that is not the article itself, another edition of the same newsroom (`bbc.co.uk` for `bbc.com`), a wire reprint (including `/ap/` and `wireStory` paths, ClickOnDetroit, Manistee News, and `aol.*`), a social repost, or a low-credibility host such as Substack or the satire and misinformation list. Known satire and low-credibility domains cap the score under 50. Substack is excluded as evidence and does not by itself cap a score. Loaded language, in English and Greek, lowers the tone score, and a rhetorical label lowers it further. Opinion and value judgements are not fact-checked as True. A column is detected from the URL, from article categories such as Απόψεις or Δημόσιο Βήμα (not the site menu), and from section labels (`opinion`, `comment`, `apopseis`, `gnomes`, `Άποψη`, `Σχόλιο`). A piece that is mostly the author's opinion says so and is capped at 65, below straight news. Reported quotes stay checkable claims. Wire copies are recognised from an AP, Reuters, or AFP credit in the byline or body when the page is not that wire’s own site, and from a title or snippet that overlaps the article title or lede, including a shorter headline with no byline, not only from a list of hosts. Episode, promo, and navigation lines, including show titles such as Decentralize.TV, are removed before claims are extracted. Short link-title lines and anything after an end-of-article marker are left out of the text. After verification, the consistency call has its own timeout; if it hangs, the score is still sent. Model calls use temperature 0 and a fixed seed, and drop either field if the API rejects it.

## X mention bot

The worker has a cron every two minutes that can reply when someone mentions the bot and the post contains an article link. It stays **off** until the secret `X_BOT_ENABLED` is the exact string `"true"`. If that secret is absent, blank, or any other value, the cron returns immediately and does not call the X API.

The bot uses the same analysis pipeline and the same URL cache as the site. A cache hit does not spend search credits. A fresh analysis shares the site's daily and monthly Tavily caps, keyed as `x:<author id>`, and is also limited by the secret `X_BOT_DAILY_CAP`. If that secret is absent, blank, or not a non-negative integer, the cap is `0` and a cache miss stays silent. Replies are capped per person and per day. Greek posts use the `/el` cache key and link to `/aletheia/el/?url=`.

State (the mention cursor, reply ids, per-user counts, and any older denylist) is stored on the existing global `TavilyCredits` Durable Object under the key `xbot`. Opted-out account ids live on that same object under `xbot_optout`. There is no new Durable Object class and no new migration.

A mention whose text is only `stop`, `unsubscribe`, or `σταμάτα` — after @mentions, links, and whitespace are removed, ignoring case — opts that account out. While the bot is enabled and still under the daily reply cap, it replies once, in reply to that post. A later `stop` does not get a second reply. `start` removes the id. While the bot is off, the cron does not call the X API, so it sends nothing. Opted-out accounts are skipped before a reply, an analysis, or any credit or cap use. A normal reply is one post: the same band as the site (High, Mixed, Low, Provisional, or Cannot assess — provisional scores are not called reliable), a short count of verdicts with no article text, the full report link, a HellenicDev credit, a Ko-fi link, and `AI bot · reply stop to opt out`. @mentions and other links are stripped so a reply cannot tag anyone or repeat an article URL. A URL still counts as 23 characters. A failed analysis is tried at most twice, with a wait between tries, then marked failed and not charged again. Mention pages are followed until the cursor, and `stop` on any fetched page is applied before analysis. Overlapping cron runs take a lease on the same Durable Object (`xbot_lock`) so they cannot both reply.

Secrets, set yourself with `npx wrangler secret put` from `backend/`:

| Secret | Purpose |
| --- | --- |
| `X_API_KEY` | Consumer key of the X app |
| `X_API_SECRET` | Consumer secret |
| `X_ACCESS_TOKEN` | Access token for the bot account |
| `X_ACCESS_SECRET` | Access token secret |
| `X_BOT_ENABLED` | `"true"` turns the mention cron on. Absent or any other value keeps it off |
| `X_BOT_DAILY_CAP` | Fresh analyses per UTC day. Absent, blank, or invalid is `0` (cache hits only) |

`X_BOT_ENABLED` and `X_BOT_DAILY_CAP` are secrets, not `[vars]`. A value in `wrangler.toml` is uploaded on every Git deploy and would overwrite the dashboard. From `backend/`:

```bash
npx wrangler secret put X_BOT_ENABLED
npx wrangler secret put X_BOT_DAILY_CAP
```

If `X_BOT_ENABLED` is not `"true"`, the bot stays off. If `X_BOT_DAILY_CAP` is absent or invalid, the fresh-analysis cap stays `0`.

Vars in `wrangler.toml` (not secrets): `X_BOT_USER_ID`, `X_BOT_HANDLE`, `X_BOT_PER_USER_DAILY`, `X_BOT_MAX_REPLIES_DAILY`.

Before setting the secret `X_BOT_ENABLED` to `"true"`: create the bot account and set the Automated label, authorise the `@hellenicdev` app `hellenicdev-aletheia` with Read and write **from the bot account** so the access token belongs to the bot, and obtain X's written approval for an AI reply bot. Pay-per-use X credits and a spending limit are required. Setting `X_BOT_DAILY_CAP` above `0` spends search credits on cache misses. A shared report link `?url=` only displays a result that is already cached; otherwise the URL is filled in and waits for a click.

## Honesty limits

Search snippets are short. A supported label means those snippets agree with the claim, not that every fact in the world was checked. Opinion and rhetorical passages are not “false”; they are not factual claims. When search is off, treat every factual label as unverified model knowledge.
