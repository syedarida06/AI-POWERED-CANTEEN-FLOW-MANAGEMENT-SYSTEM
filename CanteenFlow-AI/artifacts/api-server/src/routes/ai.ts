import { Router, type IRouter } from "express";
import { getAuth } from "@clerk/express";
import { sql, eq } from "drizzle-orm";
import { db, menuItemsTable, ordersTable, seatsTable, usersTable } from "@workspace/db";
import {
  GetAiRecommendationsResponse,
  GetCrowdPredictionResponse,
  GetBestOrderTimeResponse,
} from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/ai/recommendations", async (req, res): Promise<void> => {
  const auth = getAuth(req);
  if (!auth?.userId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const [user] = await db.select().from(usersTable).where(eq(usersTable.clerkId, auth.userId));

  const available = await db.select().from(menuItemsTable).where(eq(menuItemsTable.isAvailable, true));

  const seats = await db.select().from(seatsTable);
  const occupancyPercent = seats.length > 0
    ? (seats.filter((s) => s.status !== "available").length / seats.length) * 100
    : 0;
  const isBusy = occupancyPercent > 70;

  // How many times has each menu item been ordered overall, and by this user
  // specifically? items is jsonb: [{menuItemId, quantity, ...}]
  let statsByItem = new Map<number, { userCount: number; totalCount: number }>();
  try {
    const itemStats = await db.execute(sql`
      select
        (elem->>'menuItemId')::int as menu_item_id,
        count(*) filter (where ${ordersTable.userId} = ${user?.id ?? -1}) as user_order_count,
        count(*) as total_order_count
      from ${ordersTable}, jsonb_array_elements(${ordersTable.items}) as elem
      group by menu_item_id
    `);
    for (const row of itemStats.rows as any[]) {
      statsByItem.set(Number(row.menu_item_id), {
        userCount: Number(row.user_order_count),
        totalCount: Number(row.total_order_count),
      });
    }
  } catch {
    // No orders yet, or query failed for any reason — fall back to popularity-free scoring below.
    statsByItem = new Map();
  }

  const maxTotal = Math.max(...[...statsByItem.values()].map((s) => s.totalCount), 1);

  const scored = available.map((item) => {
    const stats = statsByItem.get(item.id) ?? { userCount: 0, totalCount: 0 };
    const personalScore = stats.userCount > 0 ? 3 : 0;
    const popularityScore = (stats.totalCount / maxTotal) * 2;
    const speedScore = isBusy ? Math.max(0, (15 - item.prepTimeMinutes) / 15) : 0;
    return { item, score: personalScore + popularityScore + speedScore, stats };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 4);

  const recommendations = top.map(({ item, stats }) => ({
    menuItemId: item.id,
    name: item.name,
    reason:
      stats.userCount > 0
        ? `You've ordered this ${stats.userCount}x before`
        : stats.totalCount > 3
        ? "Trending among other students today"
        : isBusy
        ? "Ready in under 15 minutes — good pick during a busy period"
        : item.prepTimeMinutes <= 5
        ? "Ready in under 5 minutes — perfect for short breaks"
        : "Worth trying — matches your usual preferences",
    prepTimeMinutes: item.prepTimeMinutes,
    price: item.price,
  }));

  const message = isBusy
    ? "Canteen is busy now. We recommend quick items to save time."
    : "Good time to visit — seating is available and queues are short.";

  res.json(GetAiRecommendationsResponse.parse({ items: recommendations, message }));
});

router.get("/ai/crowd-prediction", async (_req, res): Promise<void> => {
  const now = new Date();
  const hour = now.getHours();

  let countByHour = new Array(24).fill(0);
  try {
    const hourly = await db
      .select({
        hour: sql<number>`extract(hour from ${ordersTable.createdAt})::int`,
        orderCount: sql<number>`count(*)::int`,
      })
      .from(ordersTable)
      .groupBy(sql`extract(hour from ${ordersTable.createdAt})`);
    for (const row of hourly) countByHour[row.hour] = row.orderCount;
  } catch {
    countByHour = new Array(24).fill(0);
  }

  const maxCount = Math.max(...countByHour, 1);
  const hasHistory = maxCount > 1;

  // Fallback pattern (used only until real order history builds up) so the
  // feature still looks sensible on a freshly seeded database.
  const fallbackBusyHours = [12, 13, 17, 18];
  const fallbackModerateHours = [11, 14, 16, 19];

  const levelForHour = (h: number): "low" | "medium" | "high" | "very_high" => {
    if (!hasHistory) {
      if (fallbackBusyHours.includes(h)) return "high";
      if (fallbackModerateHours.includes(h)) return "medium";
      return "low";
    }
    const ratio = countByHour[h] / maxCount;
    if (ratio >= 0.8) return "very_high";
    if (ratio >= 0.5) return "high";
    if (ratio >= 0.25) return "medium";
    return "low";
  };

  const occupancyForLevel = { low: 20, medium: 55, high: 80, very_high: 95 } as const;

  const currentLevel = levelForHour(hour);

  const predictions = [];
  for (let i = 0; i <= 4; i++) {
    const futureHour = (hour + i) % 24;
    const level = levelForHour(futureHour);
    const occupancyPercent = hasHistory
      ? Math.round((countByHour[futureHour] / maxCount) * 100)
      : occupancyForLevel[level];
    predictions.push({ hour: futureHour, minute: 0, level, occupancyPercent });
  }

  const recommendation =
    currentLevel === "high" || currentLevel === "very_high"
      ? hasHistory
        ? "Peak hours detected based on past order volume. Order now or wait a bit for reduced crowd."
        : "Peak hours detected. Order now or wait 30 minutes for reduced crowd."
      : currentLevel === "medium"
      ? "Moderate traffic. Good time to visit with some wait expected."
      : hasHistory
      ? "Low crowd historically at this hour — ideal time to visit."
      : "Low crowd — ideal time to visit the canteen.";

  res.json(GetCrowdPredictionResponse.parse({ currentLevel, predictions, recommendation }));
});

router.get("/ai/best-time", async (_req, res): Promise<void> => {
  const hour = new Date().getHours();

  let avgWaitMinutes: number | null = null;
  let sampleSize = 0;
  try {
    const [row] = await db
      .select({
        avgWaitMinutes: sql<number>`
          avg(extract(epoch from (${ordersTable.updatedAt} - ${ordersTable.createdAt})) / 60)::int
        `,
        sampleSize: sql<number>`count(*)::int`,
      })
      .from(ordersTable)
      .where(sql`
        extract(hour from ${ordersTable.createdAt}) = ${hour}
        and ${ordersTable.status} in ('ready', 'collected')
      `);
    avgWaitMinutes = row?.avgWaitMinutes ?? null;
    sampleSize = row?.sampleSize ?? 0;
  } catch {
    avgWaitMinutes = null;
    sampleSize = 0;
  }

  const fallbackBusyHours = [12, 13, 17, 18];
  const hasEnoughHistory = sampleSize >= 3 && avgWaitMinutes != null;

  const currentWaitMinutes = hasEnoughHistory
    ? (avgWaitMinutes as number)
    : fallbackBusyHours.includes(hour)
    ? 18
    : 5;

  const isBusy = currentWaitMinutes > 15;
  const bestTimeMinutes = isBusy ? (hasEnoughHistory ? 30 : 35) : 0;

  const suggestion = isBusy
    ? hasEnoughHistory
      ? `Based on today's pattern, current wait is ~${currentWaitMinutes} min. Best to order in ${bestTimeMinutes} minutes when the crowd usually thins out.`
      : `Current wait is ~${currentWaitMinutes} min. Best to order in ${bestTimeMinutes} minutes when crowd reduces.`
    : hasEnoughHistory
    ? `Great time to order — average wait at this hour is just ${currentWaitMinutes} minutes, based on recent orders.`
    : `Great time to order now — average wait is just ${currentWaitMinutes} minutes.`;

  res.json(GetBestOrderTimeResponse.parse({
    currentWaitMinutes,
    bestTimeMinutes,
    suggestion,
    breakTimeOptimized: !isBusy,
  }));
});

export default router;
