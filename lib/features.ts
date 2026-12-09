// Feature flags. Flip to re-enable once the dependency is in place.
//
// PASSWORD_RESET_UI: self-service password reset (the "Забыли пароль?" link and
// the forgot-password / reset-password screens). Set to true ONLY after a
// sending domain + custom SMTP (Resend) are configured in Supabase
// (Site URL + redirect allowlist for /reset-password, EXPO_PUBLIC_SITE_URL in the
// build). Until then the reset email won't deliver reliably, so the entry point
// is hidden; beta password resets are done manually by the owner via an admin
// recovery link. The reset code stays in place and dormant.
export const PASSWORD_RESET_UI = false;

// All-history Home search. Enable only after both committed search migrations
// are applied and verified in the target Supabase project. The enabled client
// still probes the real RPC/foundation before issuing a search; false keeps the
// deployed beta on the existing month-local search with no backend probe.
export const HISTORICAL_SEARCH_UI = false;

// ANCHOR_DISPLAY: display amounts computed from the frozen EUR anchor
// (amount_eur) + historical EUR-base rates, instead of the stored
// amount_rsd/usd/eur triple. Enabled 2026-11-13 after FX-16a/16b wiring;
// complete on-device verification before tester rollout. Legacy triple is
// still written in parallel, so false fully reverts display (design §5.5).
export const ANCHOR_DISPLAY = true;
