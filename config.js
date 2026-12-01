// Only PUBLIC values go here. They are visible to every visitor, and that is by design:
// the database rules decide what each user may do.
// NEVER put a secret key (sb_secret_..., service_role, Turnstile secret) in this file.
window.TELTE_CONFIG = {
  supabaseUrl: "https://jgkuvgrleycggegdkcsg.supabase.co",
  supabaseKey: "sb_publishable_f6lsxldlYdUnnbNsm8wqJA_Q0Rp68Q9",
  turnstileSiteKey: "0x4AAAAAAGVWfWlg5tRZziXS",
  // The last part of each Edge Function URL.
  functions: { "login": "smooth-function", "complete-profile": "super-worker", "checkout": "hyper-handler", "staff-reset-2fa": "staff-reset-2fa", "tasks": "task" },
  supportUrl: "https://teltemedia.forumotion.com",
};
