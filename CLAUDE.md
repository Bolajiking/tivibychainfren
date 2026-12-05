# TVinBio

Creator-owned streaming platform: live streams, VOD, store, and live shopping behind one bio link. USDC-on-Base payments. See README.md for stack and run commands.

## Design System
Always read DESIGN.md before making any visual or UI decisions.
All font choices, colors, spacing, and aesthetic direction are defined there.
Do not deviate without explicit user approval.
In QA mode, flag any code that doesn't match DESIGN.md.

## Skill routing

When the user's request matches an available skill, ALWAYS invoke it using the Skill
tool as your FIRST action. Do NOT answer directly, do NOT use other tools first.
The skill has specialized workflows that produce better results than ad-hoc answers.

Key routing rules:
- Product ideas, "is this worth building", brainstorming → invoke office-hours
- Bugs, errors, "why is this broken", 500 errors → invoke investigate
- Ship, deploy, push, create PR → invoke ship
- QA, test the site, find bugs → invoke qa
- Code review, check my diff → invoke review
- Update docs after shipping → invoke document-release
- Weekly retro → invoke retro
- Design system, brand → invoke design-consultation
- Visual audit, design polish → invoke design-review
- Architecture review → invoke plan-eng-review
- Save progress, checkpoint, resume → invoke checkpoint
- Code quality, health check → invoke health

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Unified access release gate

Channel access, livestream/VOD access, and Store purchases are separate authorization domains:

- Following is free and never grants paid channel or content access.
- Creators may keep a channel free or publish any combination of permanent, fixed-term, monthly, and annual channel plans.
- Content policies are `public`, `members_only`, `one_time_only`, or `members_or_one_time`. A content purchase grants only that exact livestream event or VOD.
- Store contains physical and digital goods only. Store purchases never grant channel, livestream, or VOD access, and Store items are not subscriber-gated.
- Tempo is a possible future payment integration and is not part of the current Base/USDC release path.

Production deployment requires the protected `access-integration` workflow to pass. Its dedicated database must be configured with `ACCESS_E2E_SUPABASE_URL`, `ACCESS_E2E_SERVICE_ROLE_KEY`, and `ACCESS_DATABASE_URL` (mapped to `ACCESS_E2E_DATABASE_URL` for trigger-safe fixture cleanup); missing configuration is a failure, never a skipped release check. Locally, `npm run test:access-e2e` skips explicitly when the isolated environment is absent, while `npm run test:access-e2e:required` fails closed.

Before release, run:

```sh
npm test
npm run typecheck
npm run lint
npm run build
node scripts/schema-drift-check.mjs
node scripts/access-migration-check.mjs
npm run payments:preflight
npm run recurring:preflight
```

The rollout begins in `compare`. Move to `new_reads` only after the integration workflow passes and comparison telemetry has no unexplained authorization divergence. Comparison telemetry is stored in `access_comparison_divergences` (one counted row per distinct disagreement from the playback and content-policy routes); a row is unexplained while its `explanation` is null. Any divergence returns the feature to `compare`; it must never fall through to broader legacy access. Keep legacy mirrors through the documented observation window. Move to `legacy_rollback_closed` only after mirror reconciliation and zero unexplained divergences.

`ambiguous_resource_policy`, `ambiguous_legacy_subscription`, and `store_scope_quarantine` rows that could affect an allow/deny result block both `new_reads` and `legacy_rollback_closed`. Every Store-quarantined product must remain archived, unfeatured, and detached from a private resource until explicitly resolved. Historical informational quarantine may remain only when it cannot participate in authorization.

Direct physical-product mainnet payment quotes stay off behind `TVINBIO_PHYSICAL_CHECKOUT` (unset or `disabled`). Migration 0038 binds each physical quote to its encrypted delivery checkout and holds one unit of stock while the buyer pays. `canary` opens it only to `PHYSICAL_CHECKOUT_CANARY_BUYER` so the owner can place one real order through the production payment provider. Turn the switch to `enabled` only through a separate reviewed release, after that order is set as `PHYSICAL_CHECKOUT_CANARY_ORDER_ID` and `npm run payments:preflight` decrypts its delivery. Digital Store purchases and creator/content access use the current Base USDC flow. Recurring plans remain unavailable unless the recurring provider preflight, including its real Base Sepolia renewal and revocation fixture, passes.
