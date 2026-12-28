# Visual verification: repairs and SSO handoff

Load this file during the visual verification loop in `SKILL.md`.

## Typical repairs

- `bullets: "remove"` on paragraphs wrongly absorbed into a list
- `docs_update_paragraph_style` with the exact `tab_id` and a **tighter**
  bullet range (lists often bleed one paragraph too far)
- `docs_update_paragraph_style` → `NORMAL_TEXT` on body paragraphs
- `delete_content_range` on empty styled paragraphs after headings
- `docs_unbold_paragraph_range` when `find_and_replace` split bold mid-word
- Bold that looks plain in a screenshot: check `textRun.textStyle.bold`
  first, and compare with an existing tab in the same font (Rule 2 in
  [`markdown-tab-rewrite.md`](markdown-tab-rewrite.md)). Apply bold only
  when the API shows it `false`, or missing and not set by the paragraph's
  named style.

## When the browser hits SSO

Run the initial attach-first poll. If sign-in still blocks the document,
keep your headed tab in the background. Follow `sso-background-work` for the
screenshot and sign-in request. Start the pinned watcher in the same turn.
Check the expected origin and a signed-in editor marker together every 3
seconds for 2 minutes, then every 15 seconds for the rest of the 4-hour limit.
Continue independent work. On `SSO_AUTH_COMPLETE`, resume visual verification
without waiting for a reply. A redirect alone cannot confirm sign-in.
