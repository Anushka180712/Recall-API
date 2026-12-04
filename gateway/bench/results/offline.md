# Recall benchmark results

Mode: **offline (mock models, no API calls)** · seed 7 · 2026-12-04 · prices as of 2026-12-04

Each workload: 600 Q&A requests, 20 near-miss pairs, and 4 multi-turn chats of 18 turns. Repeat-heavy draws every question from 45 intents (long-tail popularity, 2-4 wordings each). Mixed makes 40% of questions one-offs that never repeat, many of them deliberately look-alike.

| Workload | Scenario | Baseline cost | With Recall | Saved | Q&A saved | Chats saved |
|---|---|---:|---:|---:|---:|---:|
| Repeat-heavy (support bot, FAQ) | Claude app on Sonnet 5.5 | $3.21 | $0.5729 | **82.2%** | 91.3% | 59.3% |
| Repeat-heavy (support bot, FAQ) | Same, routing off (cache and prompt levers only) | $3.21 | $1.02 | **68.3%** | 75.0% | 51.7% |
| Repeat-heavy (support bot, FAQ) | Claude app on Opus 5.5 | $6.42 | $1.07 | **83.4%** | 92.9% | 59.8% |
| Repeat-heavy (support bot, FAQ) | OpenAI app on GPT-6.2 Sol | $3.21 | $0.5721 | **82.2%** | 91.3% | 59.3% |
| Mixed (general assistant) | Claude app on Sonnet 5.5 | $2.94 | $0.6853 | **76.7%** | 84.6% | 59.2% |
| Mixed (general assistant) | Same, routing off (cache and prompt levers only) | $2.94 | $1.40 | **52.3%** | 52.6% | 51.5% |
| Mixed (general assistant) | Claude app on Opus 5.5 | $5.88 | $1.16 | **80.3%** | 89.7% | 59.8% |
| Mixed (general assistant) | OpenAI app on GPT-6.2 Sol | $2.94 | $0.6844 | **76.7%** | 84.6% | 59.3% |

### Cache

| Workload | Scenario | Repeats in traffic | Served from cache | Repeats caught | Wrong answers served | Near-miss pairs confused |
|---|---|---:|---:|---:|---:|---:|
| Repeat-heavy (support bot, FAQ) | Claude app on Sonnet 5.5 | 86.7% | 76.7% | 87.9% | 0 | 0 of 20 |
| Repeat-heavy (support bot, FAQ) | Same, routing off (cache and prompt levers only) | 86.7% | 76.7% | 87.9% | 0 | 0 of 20 |
| Repeat-heavy (support bot, FAQ) | Claude app on Opus 5.5 | 86.7% | 76.7% | 87.9% | 0 | 0 of 20 |
| Repeat-heavy (support bot, FAQ) | OpenAI app on GPT-6.2 Sol | 86.7% | 76.7% | 87.9% | 0 | 0 of 20 |
| Mixed (general assistant) | Claude app on Sonnet 5.5 | 52.2% | 45.9% | 87.4% | 0 | 0 of 20 |
| Mixed (general assistant) | Same, routing off (cache and prompt levers only) | 52.2% | 45.9% | 87.4% | 0 | 0 of 20 |
| Mixed (general assistant) | Claude app on Opus 5.5 | 52.2% | 45.9% | 87.4% | 0 | 0 of 20 |
| Mixed (general assistant) | OpenAI app on GPT-6.2 Sol | 52.2% | 45.9% | 87.4% | 0 | 0 of 20 |

### Routing (requests not served from cache)

| Workload | Scenario | Sent to a cheaper model | Below the tier we labelled as needed | Hard tasks sent to the small model | Escalated | Models used |
|---|---|---:|---:|---:|---:|---|
| Repeat-heavy (support bot, FAQ) | Claude app on Sonnet 5.5 | 148 of 221 | 47 | 0 of 22 | 0 | claude-sonnet-5-5 73, claude-haiku-5-5 148 |
| Repeat-heavy (support bot, FAQ) | Same, routing off (cache and prompt levers only) | 0 of 221 | 0 | 0 of 22 | 0 | claude-sonnet-5-5 221 |
| Repeat-heavy (support bot, FAQ) | Claude app on Opus 5.5 | 158 of 221 | 49 | 0 of 22 | 0 | claude-opus-5-5 63, claude-haiku-5-5 148, claude-sonnet-5-5 10 |
| Repeat-heavy (support bot, FAQ) | OpenAI app on GPT-6.2 Sol | 148 of 221 | 47 | 0 of 22 | 0 | gpt-6.2-sol 73, gpt-6-luna 148 |
| Mixed (general assistant) | Claude app on Sonnet 5.5 | 298 of 418 | 33 | 0 of 19 | 0 | claude-sonnet-5-5 120, claude-haiku-5-5 298 |
| Mixed (general assistant) | Same, routing off (cache and prompt levers only) | 0 of 418 | 0 | 0 of 19 | 0 | claude-sonnet-5-5 418 |
| Mixed (general assistant) | Claude app on Opus 5.5 | 357 of 418 | 34 | 0 of 19 | 0 | claude-opus-5-5 61, claude-haiku-5-5 298, claude-sonnet-5-5 59 |
| Mixed (general assistant) | OpenAI app on GPT-6.2 Sol | 298 of 418 | 33 | 0 of 19 | 0 | gpt-6.2-sol 120, gpt-6-luna 298 |

### Long chats

| Scenario | Input tokens as sent by the app | Sent after optimisation | Read from provider cache |
|---|---:|---:|---:|
| Claude app on Sonnet 5.5 | 313,136 | 313,058 | 244,651 |
| Same, routing off (cache and prompt levers only) | 313,136 | 313,058 | 246,341 |
| Claude app on Opus 5.5 | 313,136 | 313,058 | 244,651 |
| OpenAI app on GPT-6.2 Sol | 313,136 | 313,058 | 244,651 |

### Latency

| Scenario | Cache hit p50 / p95 | Gateway overhead on a miss p50 / p95 |
|---|---:|---:|
| Claude app on Sonnet 5.5 | 0 / 1 ms | 2 / 3 ms |
| Same, routing off (cache and prompt levers only) | 0 / 1 ms | 2 / 3 ms |
| Claude app on Opus 5.5 | 0 / 1 ms | 2 / 3 ms |
| OpenAI app on GPT-6.2 Sol | 0 / 1 ms | 2 / 3 ms |

### Answer quality

Not measured in offline mode: mock models do not write real answers. Run `npm run bench -- --live` with API keys to have a judge model compare every routed or cached answer with the requested model's answer.

### Browser extension: saved-answer reuse (same prompts, no model involved)

640 questions, 555 of them repeats of an earlier intent. Saved answers offered: 446 (445 correct, 1 wrong).
