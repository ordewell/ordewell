/**
 * What the official relay did, by day (UTC), from its own counts (src/counts.ts):
 * connects, refusals and cut sockets by reason, rooms stored and forgotten,
 * phones registered for push, and what Apple said to each notice.
 *
 *   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… npm run counts -- [days]
 *
 * The token needs Account > Account Analytics > Read and nothing else. Analytics
 * Engine keeps a row for three months, and may keep one row for several when
 * there are many: `_sample_interval` says how many each stands for.
 */
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
const days = Number(process.argv[2] ?? '7');
if (!account || !token || !Number.isInteger(days) || days < 1 || days > 90) {
  console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Account Analytics: Read). Days: 1 to 90, 7 if left out.');
  process.exit(2);
}

const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/analytics_engine/sql`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
  body: `
    SELECT toDate(timestamp) AS day, blob1 AS what, blob2 AS why, SUM(_sample_interval) AS times
    FROM ordewell_relay WHERE timestamp > NOW() - INTERVAL '${days}' DAY
    GROUP BY day, what, why ORDER BY day DESC, what, times DESC`,
});
if (!response.ok) {
  console.error(`Cloudflare answered ${response.status}: ${await response.text()}`);
  process.exit(1);
}
const rows = (await response.json()).data.map((row) => ({ ...row, times: Number(row.times) }));
if (rows.length === 0) console.log(`Nothing was counted in the last ${days} days.`);
else console.table(rows);

const total = (what, why) => rows.filter((row) => row.what === what && (!why || row.why === why)).reduce((sum, row) => sum + row.times, 0);
console.log(`connects=${total('connect')} refused=${total('refused')} cut=${total('cut')} notices=${total('apple')} notices_taken=${total('apple', 'Taken')} rooms_stored=${total('room', 'stored')} rooms_forgotten=${total('room', 'forgotten')} days=${days}`);
