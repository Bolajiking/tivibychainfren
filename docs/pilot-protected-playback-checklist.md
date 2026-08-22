# Protected playback pilot checklist

- [ ] Configure provider-issued base64 `LIVEPEER_PLAYBACK_PRIVATE_KEY` and `LIVEPEER_PLAYBACK_PUBLIC_KEY`, plus `LIVEPEER_PLAYBACK_ISSUER`; set every new stream and VOD asset to Livepeer `playbackPolicy: { type: "jwt" }`, and verify an unauthenticated direct `.m3u8` request is denied.
- [ ] Migrate existing Livepeer resources to JWT playback policy before enabling the server token route; retain public playback only for an explicitly approved rollback window.
- [ ] Rotate the provider signing key with overlap: register the new Livepeer public key first, deploy the matching server-only base64 private/public key pair and issuer, validate ES256 `pull` tokens, wait five minutes for old tokens to expire, then retire the prior provider key and repeat the direct-manifest denial check.
- [ ] Test as the creator: signed in through Privy, the creator can play both their paid live stream and VOD.
- [ ] Test as a buyer/member: an active subscription or one-time entitlement plays; an expired subscription, anonymous request, and unrelated signed-in account receive denial.
- [ ] Run a mainnet purchase and confirm the resulting entitlement unlocks playback only after the payment is confirmed.
- [ ] Simulate a failed payment and confirm no entitlement, playback token, or provider access is issued.
- [ ] Stress a limited product checkout with parallel buyers and confirm the transactional inventory guard prevents oversale.
- [ ] Wait past token expiry (five minutes), confirm provider playback fails, then reload and receive a freshly authorized token.
- [ ] Verify copied direct manifest URLs fail without the `Livepeer-Jwt` header; do not treat a hidden player URL as access control.
- [ ] Exercise the PII deletion workflow: delete encrypted delivery details and confirm backups/retention records meet the documented deletion schedule.
