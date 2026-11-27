// Only PUBLIC values go here. They are visible to every visitor, and that is by design:
// the database rules decide what each user may do.
// NEVER put a secret key (sb_secret_..., service_role, Turnstile secret) in this file.
window.TELTE_CONFIG = {
  supabaseUrl: "https://jgkuvgrleycggegdkcsg.supabase.co",
  supabaseKey: "sb_publishable_REPLACE_ME",
  turnstileSiteKey: "REPLACE_ME",
  // The last part of each Edge Function URL.
  functions: { "login": "smooth-function", "complete-profile": "super-worker" },
  supportUrl: "https://teltemedia.forumotion.com",
};
