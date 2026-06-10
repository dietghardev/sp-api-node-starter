/**
 * Example: fetch the last 24 hours of orders and print a summary.
 *
 * Usage:
 *   cp .env.example .env   # fill in your credentials
 *   npm run build
 *   npm run example:orders
 *
 * With Node 20.6+ you can load the .env automatically:
 *   node --env-file=.env dist/examples/getOrders.js
 */

import { spApiClientFromEnv } from "../client/spApiClient.js";

async function main(): Promise<void> {
  const client = spApiClientFromEnv();

  // Fetch orders created in the last 24 hours.
  const createdAfter = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  console.log(`Fetching orders created after ${createdAfter}...\n`);

  let totalOrders = 0;
  let page = 1;

  for await (const orders of client.getOrdersPages({
    CreatedAfter: createdAfter,
    OrderStatuses: ["Unshipped", "PartiallyShipped", "Shipped"],
  })) {
    console.log(`--- Page ${page++}: ${orders.length} order(s) ---`);

    for (const order of orders) {
      const total = order.OrderTotal
        ? `${order.OrderTotal.Amount} ${order.OrderTotal.CurrencyCode}`
        : "N/A";

      console.log(
        `  ${order.AmazonOrderId}  ${order.OrderStatus.padEnd(20)}  ${order.PurchaseDate.slice(0, 10)}  ${total}`
      );
    }

    totalOrders += orders.length;
  }

  console.log(`\nTotal orders: ${totalOrders}`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
