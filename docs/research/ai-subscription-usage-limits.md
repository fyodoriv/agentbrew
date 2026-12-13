# AI subscription usage limits (checked 2026-12-02)

What each coding-agent subscription costs per month, and how much use it
gives. Use it to pick a plan, or to pick which models agents (judges,
workers) should run on.

Numbers come from each vendor's own page on 2026-12-02. Vendors change them
often: re-check the linked page before you buy. "Not published" means the
vendor's page gives no number.

## Summary

| Plan | Price per month | 5-hour limit | Weekly or daily limit | Coding agent |
|---|---|---|---|---|
| Claude Pro | $20, or $17 billed yearly ($200) | 1x (base) | 1x (base) | Claude Code |
| Claude Max | $100 | 5x Pro | 5x Pro; Fable up to 50% of it | Claude Code |
| Claude Ultra | $200 | none (verified accounts) | 10x Pro; Fable up to 50% of it | Claude Code |
| ChatGPT Go | $8 | not published | not published | - |
| ChatGPT Plus | $20 | per-model message ranges (below) | "may apply", not published | Codex |
| ChatGPT Pro | $100, $200 or $500 | none | weekly allowance, not published | Codex |
| Google AI Pro | $19.99, or $199.99 yearly (third-party sources; Google's page did not render a price) | not published | 4x non-AI plans | Antigravity, Jules |
| Google AI Ultra | 5x or 20x Pro (price not rendered) | not published | 5x or 20x Pro | Antigravity, Jules |

## Claude (Anthropic)

- Claude Code and the Claude apps share one pool: the 5-hour session limit
  and the weekly limit.
- Anthropic publishes multiples (1x, 5x, 10x), not message counts.
- Fable models have their own weekly limit: up to 50% of the weekly limit
  on Max and Ultra; on Pro only through usage credits.
- See what is left: `/usage` in Claude Code, or Settings > Usage.
- Sources: [pricing](https://claude.com/pricing),
  [Claude Code with Pro or Max](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan)
  (dated 2026-10-30).

## ChatGPT and Codex (OpenAI)

Plus: local Codex messages per 5 hours, by model (OpenAI's own ranges):

| Model | Messages per 5 hours |
|---|---|
| GPT-6.2 Sol | 17-180 |
| GPT-6.2 Astra | 6-50 |
| GPT-6.1 Sol | 15-160 |
| GPT-6.1 Terra | 35-285 |
| GPT-6 Sol | 15-150 |
| GPT-6 Astra | 5-45 |
| GPT-6 Luna | 350-3,000 |

- Pro plans have no 5-hour limit, only a weekly allowance.
- Fast mode uses 2x-2.5x, Ultrafast 6x-8x the allowance.
- See what is left: `/status` in the Codex CLI.
- Source: [Codex pricing](https://learn.chatgpt.com/docs/pricing).
  Part of this page was read through a summary; re-check the ranges.

## Google AI

- Google AI Pro gives "4x" the usage of non-AI plans; Ultra gives 5x or
  20x Pro. Google publishes no daily prompt count for the Gemini app or
  Antigravity.
- Monthly extras: Colab 200 compute units, Flow 1,000 credits, Cloud
  US$40 credit, 5 TB storage (Pro).
- Gemini CLI quota (Code Assist Standard): 1,500 requests per user per day,
  across all models; Enterprise 2,000. Since June 2026 Google AI Pro and
  Ultra are served in Antigravity CLI instead of Gemini CLI (third-party
  reports; not on Google's quota page).
- Sources: [Google AI plans](https://one.google.com/about/google-ai-plans/),
  [Gemini quotas](https://docs.cloud.google.com/gemini/docs/quotas).

## Not checked

- Google's plan page did not render prices for the fetcher; the AI Pro
  price comes from third-party sources.
- Anthropic's Pro usage article returned 404.
- No vendor publishes how many tokens a "1x" or "message" holds, so plans
  cannot be compared in tokens.
