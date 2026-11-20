const SCHEDULE = "*/15 * * * *";
Deno.cron('sync', '0  *  *  *  *', () => {});
Deno.cron("weekend", "0 9 * * SAT-SUN", () => {});
Deno.cron("dynamic", SCHEDULE, () => {});
export const x = 1;
