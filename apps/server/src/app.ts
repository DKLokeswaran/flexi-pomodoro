import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db/index.js";
import { AnalyticsService } from "./services/analytics.service.js";
import { SettingsService } from "./services/settings.service.js";
import { SessionError, SessionService } from "./services/session.service.js";
import { registerRoutes } from "./routes/index.js";
import { IntervalScheduler } from "./scheduler.js";
import { clientDateAt } from "./utils/clientDay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Resolve candidate web dist folders (env, relative, cwd) to absolute paths. */
function webDistCandidates(): string[] {
  return [
    process.env.WEB_DIST,
    path.resolve(__dirname, "../../web/dist"),
    path.resolve(__dirname, "../../../web/dist"),
    path.resolve(process.cwd(), "apps/web/dist"),
  ]
    .filter((candidate): candidate is string => Boolean(candidate))
    .map((candidate) => path.resolve(candidate));
}

/** Serve the built web app if a dist folder exists; SPA fallback except /api. */
async function registerWebStatic(app: FastifyInstance): Promise<void> {
  const webDist = webDistCandidates().find((candidate) =>
    existsSync(candidate),
  );
  if (!webDist) return;

  await app.register(fastifyStatic, {
    root: webDist,
    prefix: "/",
    wildcard: false,
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api/")) {
      return reply.code(404).send({ error: "Not found" });
    }
    return reply.sendFile("index.html");
  });
}

/** Wire DB, settings hydrate, session, routes, tick scheduler, optional static UI. */
export async function buildApp() {
  const app = Fastify({ logger: true });
  const { db, stores } = await openDatabase();
  const settings = new SettingsService(stores.settings);
  await settings.hydrate();
  const analytics = new AnalyticsService(stores.analytics, settings);
  const session = new SessionService({
    session: stores.session,
    phases: stores.phases,
  });
  try {
    await session.hydrateFromStore();
    await session.runRecoveryTick(Date.now());
  } catch (error) {
    if (error instanceof SessionError && error.code === "CORRUPT_RUNTIME") {
      app.log.error(
        { err: error },
        "corrupt session_runtime; abandoning interrupted session",
      );
      await session.abandonCorruptRuntime(Date.now());
    } else {
      throw error;
    }
  }

  await registerRoutes(app, { settings, session, analytics });

  // Recompute pre-M4 rows, then catch up days missed while the process was down.
  await analytics.rebuildStaleDays();
  await analytics.finalizeDueDays();
  let lastSeenClientDate = clientDateAt(Date.now(), settings.get().timezone);

  const scheduler = new IntervalScheduler({
    intervalMs: 250,
    onTick: async (nowMs) => {
      await session.tickIfIdle(nowMs, true);
      const clientDate = clientDateAt(nowMs, settings.get().timezone);
      if (clientDate === lastSeenClientDate) return;
      lastSeenClientDate = clientDate;
      await analytics.finalizeDueDays();
    },
  });
  scheduler.start();

  app.addHook("onClose", async () => {
    scheduler.stop();
    await db.destroy();
  });

  await registerWebStatic(app);

  return { app };
}
