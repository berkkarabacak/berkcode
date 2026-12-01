// The same numeric limits apply to the Settings form and to stored settings.
export const SETTINGS_RANGES = {
  default_turn_limit: [0, 500],
  default_budget_usd: [0, 1000],
  default_max_minutes: [0, 24 * 60],
  monthly_cap_usd: [1, 100000],
  openrouter_monthly_cap_usd: [1, 100000],
  openrouter_default_budget_usd: [0, 1000],
  stuck_minutes: [0, 24 * 60],
  loop_repeats: [0, 1000],
  port: [1024, 65535],
  backup_size_limit_mb: [10, 100000],
};
