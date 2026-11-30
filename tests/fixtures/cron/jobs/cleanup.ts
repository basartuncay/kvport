Deno.cron("cleanup old data", "0 * * * *", async () => {});
Deno.cron(
  "every-6h", // object form
  { hour: { every: 6 } },
  { backoffSchedule: [1000, 5000] },
  () => {},
);
