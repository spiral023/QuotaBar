# TODO

Open items from the full code review of 2026-11-23. Steps 1–5 shipped in 2.4.1 and 2.4.2 (PR #10, PR #13). Check each item against the current code first; line numbers move.

## Structure (planned as a separate PR)

- [ ] **Split `src/main/detailsWindow.ts`** (about 780 lines). It registers almost every renderer IPC handler (settings, plans, analytics, models, window history, notifications, view mode) and manages the window itself. Move the handlers into focused modules (similar to the existing `systemIpc.ts` / `reportsIpc.ts`) and keep the controller for window lifecycle only.
- [ ] **Shared transaction engine for `quotaStore.ts` and `usageStore.ts`.** Both implement the same pattern separately: stage temp files, write a pending-transaction marker, roll forward, recover at startup. Extract one engine that both stores use. This is the highest-risk item because it touches the portable data path: keep the existing crash/recovery tests and add cross-store ones.

## To verify

- [x] **Offline fallback prices for newer Opus models.** Done: `FALLBACK_PRICES` now has every current Claude generation (LiteLLM as of 2026-11-23, which also corrects Haiku 4.5 to 1/5 USD) and `gpt-5.3-codex`. The fuzzy match no longer accepts a key that the name continues with another version number (`claude-opus-4-8` no longer resolves to `claude-opus-4`). Online lookups are unchanged for every model in the local store.
- [x] **Possible Codex double counting.** Confirmed and fixed: Codex re-emits `token_count` with an unchanged `total_token_usage` (after compaction, `turn_context` updates, or back to back), and the reader counted its `last_token_usage` again. Locally 89 such events in 37 of 140 sessions, about 0.6 % of Codex tokens. The reader now skips them.
- [ ] **Stored Codex duplicates.** The reader fix only affects new reads. Reconciliation never removes provider events, and unchanged source files are not re-read, so duplicates already in `~/.quotabar-win/usage/events` remain. Cleaning them up needs a one-off repair that is allowed to remove provider events (portable data path; see the transaction-engine item).
- [x] **Variant prices.** Explicit offline prices for GPT-5.6 and GPT-6 variants are available in 2.5.0.

## Verification on 2026-12-13

- Codex history now handles idle reset drift. Retain regression coverage for pressure charts and uncertain intervals.
- Local verification and Electron smoke tests passed with Node 22.23.5 and the npm version specified in package.json.
