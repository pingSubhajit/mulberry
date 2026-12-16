import { CATALOG_ADMIN_ROUTE, registerCatalogAdminHooks } from "../modules/catalog/adminRoutes.js"
import Fastify, { type FastifyInstance } from "fastify"
import fastifyCors from "@fastify/cors"
import fastifyMultipart from "@fastify/multipart"
import fastifyWebsocket from "@fastify/websocket"
import type { AppConfig } from "../infra/config/config.js"
import { loadConfig } from "../infra/config/config.js"
import { createDatabase, type Database } from "../infra/db/database.js"
import { DefaultGoogleTokenVerifier, type GoogleTokenVerifier } from "../infra/auth/googleTokenVerifier.js"
import { DefaultAppleTokenVerifier, type AppleTokenVerifier } from "../infra/auth/appleTokenVerifier.js"
import { createAppleCredentialClient, type AppleCredentialClient } from "../infra/auth/appleCredentialClient.js"
import { createAnalyticsRuntime } from "../infra/analytics/setup.js"
import type { PostHogTransport } from "../infra/analytics/transport.js"
import type { OutboxWorkerOptions } from "../infra/analytics/worker.js"
import { registerClientContext } from "../infra/analytics/context.js"
import { registerClientRecorder } from "../infra/analytics/clientRecorder.js"
import { runAnalyticsBackfill } from "../infra/analytics/backfill.js"
import { ClientAnalyticsService } from "../modules/analytics/service.js"
import { registerAnalyticsRoutes } from "../modules/analytics/routes.js"
import { getRemoteConfig } from "firebase-admin/remote-config"
import { firebaseApp, type FirebaseCredentials } from "../infra/firebase/app.js"
import { createPushSender } from "../infra/push/sender.js"
import { createWidgetPushSender, type WidgetPushSender } from "../infra/push/widgetSender.js"
import { PushDispatchService, type PushDispatchOptions } from "../infra/push/dispatchService.js"
import type { PushSender } from "../infra/push/types.js"
import { HttpError } from "../infra/http/HttpError.js"
import {
  createWallpaperStorage,
  SharpWallpaperImageProcessor,
  WallpaperCatalogService,
  type WallpaperImageProcessor,
  type WallpaperStorage,
} from "../modules/wallpapers/service.js"
import { LocalWallpaperStorage } from "../modules/wallpapers/localStorage.js"
import { createStickerStorage, StickerCatalogService } from "../modules/stickers/service.js"
import { ShareFrameCatalogService } from "../modules/shareFrames/service.js"
import { createShareFrameStorage, type ShareFrameStorage } from "../modules/shareFrames/storage.js"
import { registerShareFrameRoutes } from "../modules/shareFrames/routes.js"
import { AnniversaryReminderScheduler, type AnniversaryReminderOptions } from "../modules/shareFrames/anniversaryReminders.js"
import { requireSessionContext } from "../modules/_shared/session.js"
import { registerWhatsNewRoutes } from "../modules/whatsNew/routes.js"
import { StreakService } from "../modules/streak/service.js"
import { BootstrapService } from "../modules/bootstrap/service.js"
import { AuthService } from "../modules/auth/service.js"
import { DevicesService } from "../modules/devices/service.js"
import { ProfileService } from "../modules/profile/service.js"
import { PairingService } from "../modules/pairing/service.js"
import { ReactionsService } from "../modules/reactions/service.js"
import { CanvasService } from "../modules/canvas/service.js"
import {
  CanvasPhotoService,
  createCanvasPhotoStorage,
  ensureCanvasPhotoBucket,
  type CanvasPhotoStorage,
} from "../modules/canvas/photos.js"
import { CanvasPhotoSweeper, type CanvasPhotoSweeperOptions } from "../modules/canvas/photoSweep.js"
import { CanvasSyncHub } from "../modules/canvasSync/hub.js"
import { registerAuthRoutes } from "../modules/auth/routes.js"
import { registerDeviceRoutes } from "../modules/devices/routes.js"
import { registerBootstrapRoutes } from "../modules/bootstrap/routes.js"
import { registerStreakRoutes } from "../modules/streak/routes.js"
import { registerProfileRoutes } from "../modules/profile/routes.js"
import { registerPairingRoutes } from "../modules/pairing/routes.js"
import { registerReactionRoutes } from "../modules/reactions/routes.js"
import { registerCanvasRoutes } from "../modules/canvas/routes.js"
import { registerCanvasSyncRoutes } from "../modules/canvasSync/routes.js"
import { registerStickerRoutes } from "../modules/stickers/routes.js"
import { registerWallpaperRoutes } from "../modules/wallpapers/routes.js"
import { registerHealthRoutes } from "../modules/health/routes.js"
import { FeedbackService } from "../modules/feedback/service.js"
import { registerFeedbackRoutes } from "../modules/feedback/routes.js"
import { registerDebugRoutes } from "../modules/debug/routes.js"
import { AccountService } from "../modules/account/service.js"
import { registerAccountRoutes } from "../modules/account/routes.js"
import { registerAdminRoutes } from "../modules/admin/routes.js"
import { AppVersionsService, type RemoteConfigClient } from "../modules/appVersions/service.js"
import { registerAppVersionRoutes } from "../modules/appVersions/routes.js"
import { registerUpdateGate } from "../modules/appVersions/updateGate.js"
import { registerTimeZoneRecorder } from "../modules/timeZones/recorder.js"
import { ADMIN_PASSWORD_HEADER } from "../infra/http/adminAuth.js"

export interface CreateAppOptions {
  config?: AppConfig
  db?: Database
  googleVerifier?: GoogleTokenVerifier
  appleVerifier?: AppleTokenVerifier
  appleCredentials?: AppleCredentialClient
  /** Replaces PostHog's HTTP API, as in tests. */
  analyticsTransport?: PostHogTransport
  analyticsWorker?: OutboxWorkerOptions
  /** Sends PostHog the history from before analytics was keyed to people, once. On by default. */
  analyticsBackfill?: boolean
  pushSender?: PushSender
  pushOptions?: PushDispatchOptions
  widgetPushSender?: WidgetPushSender
  wallpaperStorage?: WallpaperStorage
  wallpaperImageProcessor?: WallpaperImageProcessor
  /** Replaces where share frame files live, as in tests; null leaves it unconfigured. */
  shareFrameStorage?: ShareFrameStorage | null
  /** Replaces where canvas photo files live, as in tests; null leaves it unconfigured. */
  canvasPhotoStorage?: CanvasPhotoStorage | null
  /** The unused-photo sweep's timing, or false to leave it off. */
  canvasPhotoSweep?: CanvasPhotoSweeperOptions | false
  /** The anniversary reminder pass's timing, or false to leave it off. */
  anniversaryReminders?: AnniversaryReminderOptions | false
  /** Stands in for Firebase Remote Config; null leaves it unconfigured. */
  remoteConfig?: RemoteConfigClient | null
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig()
  const db = options.db ?? (await createDatabase(config.databaseUrl))
  const googleVerifier = options.googleVerifier ?? new DefaultGoogleTokenVerifier(config)
  const appleVerifier = options.appleVerifier ?? new DefaultAppleTokenVerifier(config)
  const appleCredentials = options.appleCredentials ?? createAppleCredentialClient(config.appleSignInKey, config.appleWebSignIn)
  const { analytics, worker: analyticsWorker } = createAnalyticsRuntime(config, db, {
    transport: options.analyticsTransport,
    worker: options.analyticsWorker,
  })

  const firebaseCredentials: FirebaseCredentials = {
    serviceAccountPath: config.firebaseServiceAccountPath,
    serviceAccountJson: config.firebaseServiceAccountJson,
  }
  const pushDispatchService = new PushDispatchService(
    db,
    options.pushSender ?? createPushSender(firebaseCredentials),
    {
      canvasUpdateTtlMs: config.canvasUpdatePushTtlMs,
      pairingConfirmationTtlMs: config.pairingConfirmationTtlMs,
      canvasNudgeDelayMs: config.canvasNudgeDelayMs,
      canvasNudgePollIntervalMs: config.canvasNudgePollIntervalMs,
      canvasNudgeTtlMs: config.canvasNudgePushTtlMs,
      drawReminderBaseDelayMs: config.drawReminderBaseDelayMs,
      drawReminderPollIntervalMs: config.drawReminderPollIntervalMs,
      drawReminderTtlMs: config.drawReminderPushTtlMs,
      drawReminderMaxBackoffDays: config.drawReminderMaxBackoffDays,
      ...options.pushOptions,
    },
    options.widgetPushSender ?? createWidgetPushSender(config.apnsKeys),
    analytics,
  )

  // Profile photos share the Supabase wallpaper bucket. Their URLs leave in bootstrap and push
  // payloads, so only the wallpaper catalog, served by its own routes, may use local files.
  const storage = options.wallpaperStorage ?? createWallpaperStorage(config)
  const wallpaperStorage = options.wallpaperStorage
    ?? (config.wallpaperLocalStorageDir ? new LocalWallpaperStorage(config.wallpaperLocalStorageDir) : storage)
  const wallpaperCatalogService = new WallpaperCatalogService(
    db,
    wallpaperStorage,
    options.wallpaperImageProcessor ?? new SharpWallpaperImageProcessor(),
    config,
  )
  const stickerStorage = createStickerStorage({
    supabaseUrl: config.supabaseUrl,
    supabaseServiceRoleKey: config.supabaseServiceRoleKey,
    supabaseStickerBucket: config.supabaseStickerBucket,
    stickerLocalStorageDir: config.stickerLocalStorageDir,
  })
  const stickerCatalogService = new StickerCatalogService(db, stickerStorage, config.adminPassword)
  // Frames use the public wallpaper bucket, or local disk in development.
  const shareFrameStorage = options.shareFrameStorage !== undefined ? options.shareFrameStorage : createShareFrameStorage(config)
  const shareFrameCatalogService = new ShareFrameCatalogService(db, shareFrameStorage, config.adminPassword)
  const remoteConfig = options.remoteConfig !== undefined ? options.remoteConfig : remoteConfigFor(firebaseCredentials)
  const appVersionsService = new AppVersionsService(remoteConfig, config.adminPassword)
  void appVersionsService.refreshMinimums()

  const streakService = new StreakService(db)
  const bootstrapService = new BootstrapService(db, streakService, storage, config.wallpaperShortcutLinks, analytics)
  const authService = new AuthService(db, googleVerifier, bootstrapService, appleVerifier, appleCredentials, analytics)
  const devicesService = new DevicesService(db)
  const profileService = new ProfileService(db, bootstrapService, pushDispatchService, storage, analytics)
  const canvasPhotoStorage = options.canvasPhotoStorage !== undefined
    ? options.canvasPhotoStorage
    : createCanvasPhotoStorage(config)
  if (options.canvasPhotoStorage === undefined) {
    void ensureCanvasPhotoBucket(canvasPhotoStorage)
  }
  const canvasPhotoService = new CanvasPhotoService(db, canvasPhotoStorage)
  const canvasPhotoSweeper = options.canvasPhotoSweep === false
    ? null
    : new CanvasPhotoSweeper(db, canvasPhotoStorage, options.canvasPhotoSweep)
  const anniversaryReminders = options.anniversaryReminders === false
    ? null
    : new AnniversaryReminderScheduler(db, pushDispatchService, options.anniversaryReminders)
  const pairingService = new PairingService(db, bootstrapService, pushDispatchService, analytics, canvasPhotoService)
  const reactionsService = new ReactionsService(db, pushDispatchService, analytics)
  const canvasService = new CanvasService(db, streakService, pushDispatchService, analytics)
  const canvasSyncHub = new CanvasSyncHub(canvasService)
  const feedbackService = new FeedbackService(db, config.cannySsoPrivateKey)
  const accountService = new AccountService(
    db,
    pushDispatchService,
    storage,
    canvasSyncHub,
    appleCredentials,
    analytics,
    canvasPhotoService,
  )
  const clientAnalyticsService = new ClientAnalyticsService(db, analytics)

  const app = Fastify({ logger: false })
  await app.register(fastifyCors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type", ADMIN_PASSWORD_HEADER],
  })
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 20 * 1024 * 1024,
      files: 1,
    },
  })
  await app.register(fastifyWebsocket)

  registerClientContext(app)
  registerUpdateGate(app, appVersionsService)
  registerClientRecorder(app, db, analytics)
  registerTimeZoneRecorder(app, db)

  registerWhatsNewRoutes(app)

  app.addHook("onClose", async () => {
    pushDispatchService.dispose()
    await canvasPhotoSweeper?.stop()
    await anniversaryReminders?.stop()
    if (analyticsWorker) {
      analyticsWorker.stop()
      await flushWithin(analyticsWorker.flush(), ANALYTICS_SHUTDOWN_FLUSH_MS)
    }
    await db.end()
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      void reply.code(error.statusCode).send({ ...error.details, message: error.message })
      return
    }
    const status = (error as { statusCode?: number }).statusCode
    if (CATALOG_ADMIN_ROUTE.test(request.url) && status && status >= 400 && status < 500) {
      void reply.code(status).send({ code: "INVALID_CATALOG_INPUT", message: (error as Error).message })
      return
    }
    app.log.error(error)
    void reply.code(500).send({ message: "Internal server error" })
  })

  registerAuthRoutes(app, authService)
  registerDeviceRoutes(app, devicesService)
  registerBootstrapRoutes(app, bootstrapService)
  registerStreakRoutes(app, streakService)
  registerProfileRoutes(app, profileService)
  registerPairingRoutes(app, pairingService)
  registerReactionRoutes(app, reactionsService)
  registerCanvasRoutes(app, canvasService, canvasPhotoService, canvasPhotoStorage)
  registerCatalogAdminHooks(app, config.adminPassword)
  registerWallpaperRoutes(app, wallpaperCatalogService, wallpaperStorage)
  registerStickerRoutes(app, stickerCatalogService, stickerStorage)
  registerShareFrameRoutes(app, shareFrameCatalogService, shareFrameStorage, (token) => requireSessionContext(db, token))
  registerCanvasSyncRoutes(app, canvasSyncHub)
  registerFeedbackRoutes(app, feedbackService)
  registerAccountRoutes(app, accountService)
  registerAdminRoutes(app, config.adminPassword)
  registerAppVersionRoutes(app, appVersionsService)
  if (config.enableDebugRoutes) {
    registerDebugRoutes(app, pairingService, streakService)
  }
  registerAnalyticsRoutes(app, clientAnalyticsService)
  registerHealthRoutes(app)

  if (analyticsWorker) {
    analyticsWorker.start()
  }
  canvasPhotoSweeper?.start()
  anniversaryReminders?.start()
  if (analyticsWorker && options.analyticsBackfill !== false) {
    const backfillCutoff = new Date()
    void runAnalyticsBackfill(db, analytics, backfillCutoff).catch((error: unknown) => {
      console.error("[analytics] backfill failed", { error: error instanceof Error ? error.message : String(error) })
    })
  }

  return app
}

/** How long shutdown waits for the analytics outbox to send. Whatever's left goes after restart. */
const ANALYTICS_SHUTDOWN_FLUSH_MS = 5_000

async function flushWithin(flush: Promise<number>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  await Promise.race([flush.then(() => undefined).catch(() => undefined), timeout])
  clearTimeout(timer)
}

function remoteConfigFor(credentials: FirebaseCredentials): RemoteConfigClient | null {
  const firebase = firebaseApp(credentials)
  return firebase ? getRemoteConfig(firebase) : null
}
