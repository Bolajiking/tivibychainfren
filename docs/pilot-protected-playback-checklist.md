# Protected playback pilot checklist

Tick an item only after running its check against the real provider, chain, or database it names. Paste the JSON line each command prints into the release notes as evidence.

Code already in place: ES256 pull JWTs are minted only by `/api/livepeer/playback/[playbackId]` after the access check (`src/lib/livepeer/playback-token.ts`), paid streams and assets are created with `playbackPolicy: { type: "jwt" }`, free-to-paid changes upgrade the provider policy first (`src/lib/livepeer/policy-sync.ts`), and the player refreshes its token before the five-minute expiry.

- [ ] Configure provider-issued base64 `LIVEPEER_PLAYBACK_PRIVATE_KEY` and `LIVEPEER_PLAYBACK_PUBLIC_KEY`, plus `LIVEPEER_PLAYBACK_ISSUER`; set every new stream and VOD asset to Livepeer `playbackPolicy: { type: "jwt" }`, and verify an unauthenticated direct `.m3u8` request is denied.
  - Check: create a signing key in Livepeer Studio, set the three values in the deployment, create one paid VOD, then run `npm run verify:protected-playback -- <livepeer-playback-id>`.
- [ ] Migrate existing Livepeer resources to JWT playback policy before enabling the server token route; retain public playback only for an explicitly approved rollback window.
  - Check: `npm run audit:livepeer-policy` (read-only) lists what would change. After approval, `LIVEPEER_POLICY_MIGRATION_CONFIRM=protect-existing npm run migrate:livepeer-policy`, then re-run the audit and expect nothing left to protect.
- [ ] Rotate the provider signing key with overlap: register the new Livepeer public key first, deploy the matching server-only base64 private/public key pair and issuer, validate ES256 `pull` tokens, wait five minutes for old tokens to expire, then retire the prior provider key and repeat the direct-manifest denial check.
  - Check: after retiring the old key in Livepeer, run the verify command with `LIVEPEER_PLAYBACK_RETIRED_PRIVATE_KEY` and `LIVEPEER_PLAYBACK_RETIRED_PUBLIC_KEY` set to the old pair. The `retired_key` case must be denied and `fresh_token` allowed.
- [ ] Test as the creator: signed in through Privy, the creator can play both their paid live stream and VOD.
  - Automated route coverage: `tests/protected-playback-pilot.test.mjs`. Manual: sign in as the creator on production and play one paid live stream and one paid VOD.
- [ ] Test as a buyer/member: an active subscription or one-time entitlement plays; an expired subscription, anonymous request, and unrelated signed-in account receive denial.
  - Automated route coverage for every rollout phase: `tests/protected-playback-pilot.test.mjs`. Manual: repeat with a member account, a one-time buyer, an expired member, a signed-out browser, and an unrelated account. Add `--app <origin> --tivi-id <id>` to the verify command to check the anonymous case against the deployed route.
- [ ] Run a mainnet purchase and confirm the resulting entitlement unlocks playback only after the payment is confirmed.
  - Manual: buy a one-time VOD with real USDC on Base and confirm playback stays locked until settlement returns `settled`.
- [ ] Simulate a failed payment and confirm no entitlement, playback token, or provider access is issued.
  - Automated: `tests/protected-playback-pilot.test.mjs` proves a reverted, mismatched or unconfirmed transfer never reaches settlement and that a viewer without an entitlement gets no token.
- [ ] Stress a limited product checkout with parallel buyers and confirm the transactional inventory guard prevents oversale.
  - Check: `COMMERCE_TEST_DATABASE_URL=<disposable server>/tivi_test COMMERCE_STRESS_CONFIRM=create-scratch-database npm run test:oversale-stress -- --inventory 5 --buyers 40`. It reports two verdicts: no oversale, and sells through (every unit goes to a paying buyer).
- [ ] Wait past token expiry (five minutes), confirm provider playback fails, then reload and receive a freshly authorized token.
  - Check: add `--wait-expiry` to the verify command (about five and a half minutes). Then reload the watch page and confirm it plays.
- [ ] Verify copied direct manifest URLs fail without the `Livepeer-Jwt` header; do not treat a hidden player URL as access control.
  - Check: the `no_token` case of the verify command. Add `--other <second-gated-playback-id>` to confirm a token for one video cannot open another.
- [ ] Exercise the PII deletion workflow: delete encrypted delivery details and confirm backups/retention records meet the documented deletion schedule.
  - Blocked until physical-product mainnet checkout is enabled through its separate reviewed release.
