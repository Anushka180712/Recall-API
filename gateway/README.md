# Recall gateway

**Pay less for Claude and ChatGPT API calls without getting worse answers.**

Recall gateway sits between your app and the Anthropic and OpenAI APIs. It speaks both APIs, so you change one
line (the base URL) and keep the rest of your code. Every request then goes through five cost levers, each with a
guard that protects answer quality, and a dashboard shows what you spent, what you saved, how fast it was and how
good the answers stayed.

<img src="../docs/images/gateway-overview.png" alt="Recall dashboard: $1.02 saved in 24 hours, spend with and without Recall, savings by lever" width="900" />

| Lever | What it does | What protects quality |
|---|---|---|
| **Response cache** | Repeated questions are answered instantly at no cost. Re-worded questions ("how do I reverse a linked list in python" vs "Python: reverse a linked list?") reuse the earlier answer too. | Only reused inside the identical setup (same model, system prompt, tools, history). Never for "latest/today/price" questions or "give me another one". Differing numbers, quoted text, negations or names block a match. Borderline matches are checked by a small model. A thumbs-down retires the answer. |
| **Model routing** | Easy prompts go to a small model (Claude Haiku 5.5, GPT-6 Luna), harder ones to a medium or large one. Ask for model `auto` and Recall picks. | Never routes above the model you asked for. Never moves a conversation to a cheaper model mid-way. Empty, refused or "I'm not sure" answers from a small model are redone on the requested model before you see them. Requests a different model could break (forced tool use, thinking blocks in history) are left alone. |
| **Prompt optimisation** | Tidies whitespace, drops double-sent messages, and trims very long conversations. | Code blocks and assistant messages are never edited. Trimming keeps the first request and the latest turns and never splits a tool call from its result. |
| **Provider prompt caching** | Shapes requests so Anthropic and OpenAI bill repeated prompt prefixes at their cache rate (about a tenth of the input price). | Turned on for Anthropic only when the prefix is likely to be read again, so you don't pay the cache-write premium for one-off prompts. |
| **Batching** | Work that can wait goes through the providers' batch APIs at half price. Duplicates in a job are sent once; answers already in the cache come back immediately. | Same routing and quality guards as live traffic. |

And around them:

- **Monitoring dashboard**: spend vs. what it would have cost, savings by lever, p50/p95/p99 latency, time to first
  token, cache hit rate, model mix, routing decisions, errors, and every request with its full cost breakdown.
- **Quality monitoring**: a sample of routed and cache-served requests is re-asked to the model you requested and
  a judge model scores the answer you got (shadow evaluation). Plus automatic flags and a feedback endpoint.
- **Budgets and alerts**: daily or monthly limits for all traffic, a key or a project. When one runs out: alert,
  switch to the smallest models, or block. Warnings at 80%, posted to Slack, Discord or any webhook.
- **API keys per app**, or apps can send their own Anthropic/OpenAI key (used for that request only, never stored).
- **Playground**: a chat window for Claude and ChatGPT models through the gateway, with the model, cache status,
  cost and saving shown under every answer. Useful if you just want a cheaper way to chat with your own API key.
- **Mock mode**: try everything, including the dashboard and the demo, without an API key or any spend.

## What it actually saves (benchmark)

Numbers from `npm run bench`, which replays a hand-written workload through a real gateway and compares it with
sending every request straight to the model the app asked for. Full tables: [bench/results/offline.md](bench/results/offline.md).

| Traffic | App asks for | Cost without Recall | With Recall | Saved | Saved with routing off |
|---|---|---:|---:|---:|---:|
| Repeat-heavy (support bot, FAQ: 87% of questions asked before) | Claude Sonnet 5.5 | $3.21 | $0.57 | **82%** | 68% |
| Mixed (general assistant: 52% asked before, 40% one-offs) | Claude Sonnet 5.5 | $2.94 | $0.69 | **77%** | 52% |
| Mixed | Claude Opus 5.5 | $5.88 | $1.16 | **80%** | |
| Mixed | GPT-6.2 Sol | $2.94 | $0.68 | **77%** | |

What the benchmark found, good and bad:

- **Wrong cached answers: 0.** 88% of repeated questions (re-worded 2-4 ways) were answered from the cache, and none
  of the 20 look-alike pairs ("convert 5 km" vs "50 km", "capital of Australia" vs "Austria") got the other's
  answer. The first run got 2 of the 20 wrong ("into French" vs "into German", and "Is Python faster than
  JavaScript?" vs the reverse); the name and comparison guards were added because of it.
- **Hard tasks routed to a small model: 0.** System design, proofs, concurrency reviews and migrations stay on the
  medium or large model. The first run sent some of them to the small model; new router signals fixed that.
- **Where quality could slip:** 8-22% of the requests that reached a model went one tier below the tier we had
  labelled them as needing. Almost all of them are short "explain X" questions (closures, OAuth, CAP theorem) that
  went to Claude Haiku 5.5 or GPT-6 Luna. Our labels are cautious, but this is exactly what the quality monitor
  and `--live` are for. If you'd rather not take that risk, turn routing off: the cache and prompt levers alone
  still saved 52-68%.
- **Long chats** (18 turns, full history re-sent each turn) cost 52-60% less, mostly because repeated history is
  billed at the provider's cache rate.
- **Speed:** the gateway adds 2-3 ms (p50/p95) to a request; cache hits come back in under 1 ms instead of seconds.

What is real and what isn't in these numbers: cache hits, wrong hits, routing decisions, tokens sent and gateway
overhead are measured. Prices are the providers' list prices. Offline the models are simulated, so answer length
is the labelled length for each question (the same with and without Recall) and the provider prompt cache follows
the providers' documented rules. **Answer quality is not measured offline.** With API keys,
`npm run bench -- --live` sends real traffic (about 120 requests per scenario, a few dollars), has a judge model
compare every routed or cached answer with the requested model's answer, and writes `bench/results/live.md`.
Your savings depend mostly on how often your users repeat themselves: the dashboard shows your real numbers within a day.

## Contents

1. [What it actually saves (benchmark)](#what-it-actually-saves-benchmark)
1. [Quick start](#quick-start)
2. [Connect your app](#connect-your-app)
3. [How each lever works](#how-each-lever-works)
4. [How savings are measured](#how-savings-are-measured)
5. [Quality monitoring](#quality-monitoring)
6. [Batching](#batching)
7. [Budgets, alerts and keys](#budgets-alerts-and-keys)
8. [Configuration](#configuration)
9. [API reference](#api-reference)
10. [Models and prices](#models-and-prices)
11. [Deploying](#deploying)
12. [Development and tests](#development-and-tests)
13. [FAQ](#faq)

## Quick start

Needs **Node.js 22.5 or newer** (the gateway stores its data with Node's built-in SQLite; nothing native to compile).

```bash
git clone https://github.com/Anushka180712/Recall-API.git
cd Recall-API/gateway
npm install

# See it work first, with fake models and sample traffic (no key, no spend):
npm run demo                 # then open http://127.0.0.1:8787

# Run it for real:
export ANTHROPIC_API_KEY=sk-ant-...     # either or both
export OPENAI_API_KEY=sk-...
npm start                    # dashboard and API on http://127.0.0.1:8787
```

You will see:

```
  Recall gateway 2.0.0

  Dashboard     http://127.0.0.1:8787
  OpenAI API    http://127.0.0.1:8787/v1        (base_url for the OpenAI SDK)
  Anthropic API http://127.0.0.1:8787           (base_url for the Anthropic SDK)
  Providers     Anthropic, OpenAI
  Auth          open on localhost (create a key in the dashboard to require one)
```

On your own machine nothing else is needed: requests from localhost are accepted until you create a key. If other
machines will reach the gateway, set `RECALL_ADMIN_TOKEN` and create keys (see [Budgets, alerts and keys](#budgets-alerts-and-keys)).

Other commands:

```bash
npm run mock                 # real server, fake models, no sample traffic
npm run key -- --name "support bot" --project support   # create a gateway key from the terminal
node bin/recall-gateway.js start --port 9000 --host 0.0.0.0
```

## Connect your app

Point the SDK at the gateway. Nothing else changes: requests, responses, streaming and errors keep the provider's
own format.

**OpenAI SDK (Python)**

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="rk-...")   # gateway key, or your own sk-... key

r = client.chat.completions.create(
    model="gpt-6.2-sol",          # or "auto" to let Recall choose
    messages=[{"role": "user", "content": "Explain idempotency in one paragraph"}],
)
print(r.choices[0].message.content)
```

**Anthropic SDK (Python)**

```python
import anthropic

client = anthropic.Anthropic(base_url="http://127.0.0.1:8787", api_key="rk-...")

msg = client.messages.create(
    model="claude-opus-5-5",      # easy prompts may be served by a smaller Claude
    max_tokens=1024,
    messages=[{"role": "user", "content": "Explain idempotency in one paragraph"}],
)
print(msg.content[0].text)
```

**Node**

```js
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

const openai = new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: process.env.RECALL_KEY });
const claude = new Anthropic({ baseURL: "http://127.0.0.1:8787", apiKey: process.env.RECALL_KEY });
```

**Claude Code**

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=rk-...
claude
```

**Chat apps** (Open WebUI, LibreChat, LobeChat, Chatbox, TypingMind, Continue, Cursor and anything else that takes a
custom OpenAI endpoint): API base URL `http://<host>:8787/v1`, API key `rk-...`, model `auto` or any id from
`GET /v1/models`.

**Using ChatGPT or Claude in the browser** (no API)? The Recall browser extension in the root of this repository
catches questions you already asked on chatgpt.com and takes you to the earlier answer. Its popup can also show this
gateway's savings: enter the gateway address under *API savings*.

Every response carries headers that say what happened:

```
x-recall-request-id: req_...         look it up in the dashboard
x-recall-model:      claude-haiku-5-5 the model that actually answered
x-recall-cache:      miss | exact | semantic
x-recall-route:      complexity | served-from-cache | escalated:empty | ...
x-recall-cost-usd:   0.000412
x-recall-saved-usd:  0.003300
```

Per-request controls (all optional):

| Header | Effect |
|---|---|
| `x-recall-cache: off` (or `Cache-Control: no-cache`) | skip the response cache |
| `x-recall-route: off` | use exactly the requested model |
| `x-recall-min-tier: medium` | never go below this tier |
| `x-recall-optimize: off` | send the prompt untouched |
| `x-recall-batch: true` | queue for the batch API (50% off), returns `202` |
| `x-recall-project: name` | group spend by project (budgets can target it) |
| `x-recall-cache-ttl-hours: 2` | keep this answer for 2 hours |

## How each lever works

### Response cache

Two layers:

1. **Exact**: the same request again (same model, system prompt, tools, history, settings and final message).
2. **Similar question**: same everything except the final user message, which is re-worded. Matching uses OpenAI
   `text-embedding-3-small` vectors when an OpenAI key is set ($0.02 per million tokens), or else the same offline
   matcher the browser extension uses (stemmed TF-IDF plus character trigrams). Thresholds: 0.93 for embeddings, 0.86
   for the local matcher.

Guards, in order:

- `temperature` above `cache.maxTemperature`, `n > 1`, or a cache-off header: no caching at all.
- The prompt asks for something new ("another one", "regenerate", "from scratch", in 9 languages) or needs current
  information ("latest", "today", news, prices, "in 2026"): no caching at all.
- Small talk, follow-ups ("make it shorter"), pasted code or long documents, images and files, tool results: exact
  repeats only.
- A similar-question match is refused when the two prompts contain different numbers, different quoted text, or one
  is negated and the other isn't.
- Matches scoring below `cache.verifyBelow` (0.97) are confirmed by a small model (Claude Haiku 5.5 / GPT-6 Luna)
  before reuse. That check costs a fraction of a cent and is counted against the saving.
- Answers that were refused, empty, or carry thinking blocks (which belong to their original conversation) are not
  stored. Answers with tool calls are only reused for exact repeats.
- A thumbs-down on an answer (dashboard or `POST /v1/recall/feedback`) retires it.
- `cache.scope`: `shared` (apps behind the gateway share answers) or `key` (each key has its own cache). A request
  that brings its own provider key always gets its own cache.

### Model routing

Each request gets a complexity score between 0 and 1 from readable signals: the length of the ask and the context,
code, maths, several questions in one, words like "prove", "design", "debug", "trade-offs", "step by step", scale
numbers ("100 million a day"), concurrency and distributed-systems terms, "including X, Y and Z" lists, tools,
requested effort or thinking, long outputs, deep conversations; and, pulling the other way, "translate", "fix the
grammar", "classify", "define", short simple questions. The score picks a tier:

| Score | Tier | Claude | OpenAI |
|---|---|---|---|
| below 0.30 | small | `claude-haiku-5-5` | `gpt-6-luna` |
| 0.30 to 0.50 | medium | `claude-sonnet-5-5` | `gpt-6.2-sol` |
| 0.50 and up | large | `claude-opus-5-5` | `gpt-6.2-astra` |

The signals for every request are in the dashboard, and *Routing → Try a prompt* shows the decision for any text
without sending it.

Rules that keep quality:

- **Downgrade only** (default mode): the gateway may pick a cheaper model than requested, never a more expensive one.
  `auto`, `auto-claude` and `auto-openai` let it choose freely.
- **Frontier models** (Claude Fable) are never downgraded unless you set `routing.downgradeFrontier`.
- **Sticky conversations**: once a conversation used a model, later turns never go to a cheaper one. This also keeps
  the provider's prompt cache warm (caches are per model).
- **Escalation**: if a downgraded answer comes back empty, refused, or opens with "I'm not sure / I can't", the
  request is re-sent to the requested model and the client only sees that answer. The wasted call is counted.
- **Left alone**: forced tool use, conversations with thinking blocks, `n > 1`, unknown models.
- **Compatibility fixes** when the model changes: sampling parameters and fixed thinking budgets that Claude 5.x
  models reject are removed, `max_tokens` becomes `max_completion_tokens` for GPT-5/6, OpenAI requests with tools
  never go to GPT-6 Luna, and a parameter a model rejects is dropped and the call retried once.

### Prompt optimisation

Lossless edits only: trailing spaces, runs of blank lines and repeated spaces outside code blocks; a user message
sent twice in a row; a system prompt pasted again as a user message. Conversations longer than
`optimize.maxHistoryTokens` (48K) are trimmed to the first user message plus the most recent turns, with a note telling
the model that earlier messages were left out. The cut point moves in blocks so the provider cache keeps working.
Every edit is deterministic: the same conversation always produces the same prefix.

### Provider prompt caching

- **Anthropic**: adds top-level `cache_control: {type: "ephemeral"}` (automatic caching) when the prompt is long enough
  and its prefix is likely to be read again: a conversation in progress, or the same system prompt and tools seen in
  the last five minutes. Cache reads cost about a tenth of the input price; writes cost 1.25x, which is why one-off
  prompts are left alone. Requests that already set `cache_control` are not changed.
- **OpenAI**: caching is automatic for prompts over 1,024 tokens. The gateway sets a stable `prompt_cache_key` from the
  system prompt and tools, so requests sharing a prefix land on the same cache.

## How savings are measured

For every request the **baseline** is what it would have cost sent as-is, straight to the model you asked for
(for `auto`, the provider's large tier), at list price. The saving is split by lever:

| Lever | Saving |
|---|---|
| Model routing | cost on the requested model − cost on the model used (minus any escalated call) |
| Response cache | full baseline of the original answer − lookup cost (embedding, verifier) |
| Prompt optimisation | tokens removed × input price of the requested model |
| Provider prompt cache | full input price − what the cached/written tokens actually cost (can be negative on a cache write) |
| Batch | 50% of the call |

Costs use the provider's own `usage` numbers from each response. Shadow evaluations are shown as their own cost on
the Quality page.

## Quality monitoring

<img src="../docs/images/gateway-quality.png" alt="Quality page: average judge score, share rated equivalent, evaluations per lever" width="900" />

- **Shadow evaluation** (`quality.shadowRate`, default 5%): a sample of requests answered by a cheaper model or from
  the similar-question cache is re-asked to the baseline model in the background. A judge (Claude Sonnet 5.5 or
  GPT-6.2 Sol) scores the served answer 1 to 10 against it: 8 or more counts as equivalent. Only server keys are ever
  used for this, never a key a client sent.
- **Automatic flags**: empty, refused, truncated and escalated answers.
- **Feedback**: `POST /v1/recall/feedback {"request_id": "req_...", "rating": 1 | -1}`.

If the average drops, raise `routing.thresholds`, raise the cache thresholds, or set `x-recall-min-tier` for that
traffic.

## Batching

```bash
curl http://127.0.0.1:8787/v1/recall/batches \
  -H "Authorization: Bearer $RECALL_KEY" -H "content-type: application/json" \
  -d '{"webhook": "https://example.com/done", "requests": [
    {"custom_id": "t1", "body": {"model": "gpt-6.2-sol",
      "messages": [{"role": "user", "content": "Tag this ticket: refund not received"}]}},
    {"custom_id": "t2", "format": "anthropic", "body": {"model": "claude-sonnet-5-5", "max_tokens": 200,
      "messages": [{"role": "user", "content": "Tag this ticket: app crashes on login"}]}}
  ]}'
# -> 202 {"id": "job_...", "status": "in_progress", ...}

curl http://127.0.0.1:8787/v1/recall/batches/job_... -H "Authorization: Bearer $RECALL_KEY"
# -> {"status": "completed", "cost_usd": ..., "baseline_cost_usd": ..., "results": [{custom_id, response, ...}]}
```

Or add `x-recall-batch: true` to a normal call: it returns `202` with an item id to poll at
`/v1/recall/batches/items/<id>` (and `x-recall-webhook: <url>` to be called when it is done).

Queued requests are sent every 30 seconds (`batch.flushSeconds`) through Anthropic Message Batches and the OpenAI
Batch API; results are collected every 30 seconds. Most batches finish within an hour, at most 24. Batches use the
gateway's own provider keys.

## Budgets, alerts and keys

- **Keys**: *API keys* in the dashboard, or `npm run key`. Each app gets its own `rk-...` key; spend is tracked per
  key and per project (`x-recall-project`, or the key's default project). Once any key exists, every request needs one.
  Keys can also be listed in `RECALL_GATEWAY_KEYS=key1,key2`.
- **Bring your own key**: an app may send `sk-ant-...` or `sk-...` instead. It is used for that request and never
  stored; spend appears under a short fingerprint of the key.
- **Admin token**: `RECALL_ADMIN_TOKEN` protects the dashboard and `/api`. Without it the dashboard only answers
  requests from the same machine.
- **Budgets**: per day or month; for all traffic, a key or a project; action `alert`, `downgrade` (smallest models) or
  `block` (HTTP 429). Warnings at 80% and at 100%.
- **Alerts** appear in the dashboard and are posted to `alerts.webhookUrl` / `RECALL_ALERT_WEBHOOK` as
  `{"text": ..., "content": ..., "alert": {...}}`, which Slack and Discord accept directly.

## Configuration

Settings are read from defaults, then `recall.config.json` (or `RECALL_CONFIG=path`), then environment variables.
Most of them can also be changed in the dashboard (*Settings*); those changes are stored in the database and win.

| Environment variable | Meaning |
|---|---|
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | provider keys the gateway uses |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` | upstream endpoints (e.g. a regional or enterprise endpoint) |
| `RECALL_PORT` / `PORT`, `RECALL_HOST` | where to listen (default `127.0.0.1:8787`) |
| `RECALL_DATA_DIR` | where the SQLite database lives (default `.recall`) |
| `RECALL_ADMIN_TOKEN` | protects the dashboard and admin API |
| `RECALL_GATEWAY_KEYS` | comma-separated keys accepted in addition to dashboard keys |
| `RECALL_ALERT_WEBHOOK` | webhook for alerts |
| `RECALL_MOCK=1` | fake models: no API calls, no spend |

See [`recall.config.example.json`](recall.config.example.json) for the file format. The main sections are `cache`,
`routing`, `optimize`, `providerCache`, `batch`, `quality`, `alerts` and `pricing` (add or override model prices).
`logBodies: false` stops the gateway from storing prompt and answer previews.

## API reference

| Method and path | |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions, streaming included |
| `POST /v1/messages` | Anthropic Messages, streaming included |
| `POST /v1/messages/count_tokens` | passed to Anthropic |
| `GET /v1/models` | known models plus `auto` |
| `POST /v1/recall/batches`, `GET /v1/recall/batches/:id`, `GET /v1/recall/batches/items/:id` | batch jobs |
| `POST /v1/recall/feedback` | `{request_id, rating}` |
| `POST /v1/recall/route` | what would happen to a request, without sending it |
| `GET /v1/recall/usage?range=24h` | spend and savings for the calling key |
| `GET /healthz` | liveness and which providers are configured |
| `/api/*` | admin API used by the dashboard (overview, requests, cache, budgets, alerts, keys, settings, batches, quality) |

## Models and prices

List prices in USD per million tokens, checked on 2026-12-04 against the Anthropic and OpenAI model pages. They live
in [`src/pricing.js`](src/pricing.js); override or add models with `pricing` in the config file.

| Model | Tier | Input | Output | Cache read |
|---|---|---|---|---|
| `claude-fable-5-2` | frontier | 8.00 | 40.00 | 0.20 |
| `claude-opus-5-5` | large | 4.00 | 20.00 | 0.20 |
| `claude-sonnet-5-5` | medium | 2.00 | 10.00 | 0.10 |
| `claude-haiku-5-5` | small | 0.10 (0.50 above 100K) | 0.50 (2.50 above 100K) | 0.01 |
| `gpt-6.2-astra` | large | 8.00 | 40.00 | 0.40 |
| `gpt-6.2-sol` | medium | 2.00 | 10.00 | 0.10 |
| `gpt-6.1-terra` | medium | 1.00 | 5.00 | 0.05 |
| `gpt-6-luna` | small | 0.10 | 0.50 | 0.01 |

Batch APIs bill 50% of these. Older models (Claude Opus 5 / 4.x, Sonnet 5 / 4.6, Haiku 4.5, GPT-5.x, GPT-4o) are
priced too and pass through unchanged.

## Deploying

### One click

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Anushka180712/Recall-API)

Render reads [`render.yaml`](../render.yaml), builds the Docker image and asks for three values: an admin token
(your dashboard password, pick a long one) and your Anthropic and/or OpenAI keys. Leave the keys empty if you'd
rather paste them in the dashboard. The blueprint adds a 1 GB disk so the cache and history survive deploys;
disks need a paid instance, so on the free instance delete the `disk` block (the data then resets on each deploy).

**Railway:** New project, *Deploy from GitHub repo*, pick this repository. [`railway.json`](../railway.json) tells it
to build `gateway/Dockerfile`. Add a volume mounted at `/data` and a public domain in the service settings.

**Fly.io:** from the repository root, `fly launch --copy-config --no-deploy`, then
`fly volumes create recall_data --size 1` and `fly deploy` ([`fly.toml`](../fly.toml)).

### First run

If the gateway starts without `RECALL_ADMIN_TOKEN`, the dashboard shows a setup screen: pick an admin token and
paste your provider keys. So that nobody who finds the URL first can claim it, setup also asks for a one-time code
that the gateway prints in its logs at startup (Render and Railway: the *Logs* tab; Docker: `docker compose logs`).
Keys saved there live in the gateway's data file; environment variables always win over them. You can add, replace,
remove and test provider keys later in *Settings → Provider keys*.

<img src="../docs/images/gateway-setup.png" alt="First-run setup: setup code, admin token, Anthropic and OpenAI keys" width="520" />

### Docker

```bash
# from the repository root
docker compose up -d          # builds gateway/Dockerfile, keeps data in a volume, port 8787
docker compose logs recall    # shows the one-time setup code
```

Or without compose:

```bash
docker build -f gateway/Dockerfile -t recall-gateway .
docker run -p 8787:8787 -e ANTHROPIC_API_KEY -e OPENAI_API_KEY -e RECALL_ADMIN_TOKEN=$(openssl rand -hex 24) \
  -v recall-data:/data recall-gateway
```

The image listens on `$PORT` when the host sets one (Render, Railway), otherwise 8787. Requests that arrive through
a reverse proxy (an `X-Forwarded-For` header) never count as "this machine", so the localhost conveniences stay
local. Put the gateway behind HTTPS when other machines reach it, and create a key per app. One process handles
thousands of requests per minute; the database is a single SQLite file in `RECALL_DATA_DIR`.

## Development and tests

```bash
cd gateway
npm test                     # 32 tests: units, plus a real server driven over HTTP and through both official SDKs
npm run bench                # the benchmark above (offline, ~5 seconds); add -- --live to use real models
npm run demo                 # dashboard with sample data
node scripts/screenshots.js  # regenerate docs/images/gateway-*.png (needs Playwright from the repo root)
```

Layout:

```
gateway/
  bin/recall-gateway.js   CLI: start, demo, key
  src/server.js           HTTP server, /v1 provider API, static dashboard
  src/pipeline.js         one request: budget > cache > route > optimise > call > account
  src/cache.js            exact + similar-question cache and its guards
  src/embed.js            OpenAI embeddings or the extension's local matcher
  src/router.js           complexity score, tiers, sticky routes, escalation
  src/optimizer.js        whitespace, dedupe, history trimming
  src/providerCache.js    Anthropic cache_control / OpenAI prompt_cache_key
  src/compat.js           parameter fixes when the model changes
  src/batch.js            batch queue, de-duplication, submit and collect
  src/quality.js          shadow evaluation, judge, cache verifier, feedback
  src/budgets.js          budgets; src/alerts.js alerts and webhooks; src/auth.js keys
  src/metrics.js          dashboard aggregates; src/api.js admin API
  src/pricing.js          model catalogue and prices
  src/setup.js            first-run setup and provider keys saved from the dashboard
  src/providers/          official SDK clients, and the mock models
  public/                 the dashboard (plain HTML, CSS and JS; no build step)
  bench/                  benchmark workload (prompts.json), runner and results
```

## FAQ

**Will my answers get worse?** The levers are built to avoid it, and the Quality page measures it on your own traffic
instead of asking you to trust that. If you want routing only on request, set `routing.mode` to `auto-only` and send
`model: "auto"` where you are happy to let Recall choose.

**Does it add latency?** Routing and optimisation are local and take well under a millisecond. Cache hits return in a
few milliseconds. A similar-question lookup with OpenAI embeddings adds one embedding call (typically 50-150 ms) on
cache misses; use the local matcher if that matters more than recall.

**Is my data stored?** Requests are logged in the local SQLite file (prompt and answer previews, tokens, cost) so the
dashboard can show them. Set `logBodies: false` to keep only numbers. Cached answers are stored until they expire
(`cache.ttlHours`). Nothing is sent anywhere except to Anthropic and OpenAI.

**Which features of the APIs work?** Everything in the request body is passed through: tools, images, documents,
structured outputs, thinking, effort, stop sequences, metadata, and the `anthropic-beta` header. Endpoints other than
the ones listed are not proxied.

**Can I use it with Azure OpenAI, Bedrock or Vertex?** Point `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` at any endpoint
that speaks the same API. Native Bedrock and Vertex clients are not built in.
