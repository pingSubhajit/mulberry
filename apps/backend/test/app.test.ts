import { newDb } from "pg-mem"
import { createHmac } from "node:crypto"
import type { FastifyInstance } from "fastify"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createApp } from "../src/app/createApp.js"
import { runBackfills, runMigrations, type Database } from "../src/infra/db/database.js"
import { canonicalTimeZone } from "../src/modules/timeZones/recorder.js"
import { PushDispatchService, type CanvasEditor } from "../src/infra/push/dispatchService.js"
import type { MulberryPushMessage, PushSender, ReactionLiveActivityMessage } from "../src/infra/push/types.js"
import type { WidgetPushResult, WidgetPushSender, WidgetPushTarget } from "../src/infra/push/widgetSender.js"
import type { DevicePlatform } from "../src/contracts/devices.js"
import type { SessionRecord } from "../src/contracts/dbRecords.js"
import type { RemoteConfigTemplate, Version } from "firebase-admin/remote-config"
import type { RemoteConfigClient } from "../src/modules/appVersions/service.js"
import type {
  ProcessedWallpaperImage,
  WallpaperImageProcessor,
  WallpaperStorage,
} from "../src/modules/wallpapers/service.js"

describe("Mulberry backend", () => {
  let app: FastifyInstance
  let db: Database
  let pushSender: RecordingPushSender
  let widgetSender: ScriptedWidgetPushSender
  let wallpaperStorage: RecordingWallpaperStorage
  let remoteConfig: FakeRemoteConfig

  beforeEach(async () => {
    const memoryDb = newDb({
      autoCreateForeignKeyIndices: true,
    })
    const adapter = memoryDb.adapters.createPg()
    const pool = new adapter.Pool()
    await runMigrations(pool)
    db = {
      query: pool.query.bind(pool),
      transaction: async (fn) => {
        await pool.query("BEGIN")
        try {
          const result = await fn({ query: pool.query.bind(pool) })
          await pool.query("COMMIT")
          return result
        } catch (error) {
          await pool.query("ROLLBACK")
          throw error
        }
      },
      end: async () => {
        await pool.end()
      },
    }
    pushSender = new RecordingPushSender()
    widgetSender = new ScriptedWidgetPushSender()
    wallpaperStorage = new RecordingWallpaperStorage()
    remoteConfig = new FakeRemoteConfig()
    app = await createApp({
      remoteConfig,
      db,
      pushSender,
      pushOptions: { debounceMs: 20, widgetReloadDelayMs: 0 },
      widgetPushSender: widgetSender,
      wallpaperStorage,
      wallpaperImageProcessor: new FakeWallpaperImageProcessor(),
      config: {
        port: 8080,
        databaseUrl: "postgres://unused",
        googleClientId: "",
        googleAllowedClientIds: [],
        allowDevGoogleTokens: true,
        enableDebugRoutes: true,
        adminPassword: "admin-password",
        cannySsoPrivateKey: "test-canny-secret",
        wallpaperShortcutLinks: { "com.subhajit.mulberry.beta.dev": "https://www.icloud.com/shortcuts/dev-link" },
      },
    })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
  })

  it("issues an app session from a development Google token", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: {
        idToken: "dev-google:subhajit@elaris.dev:Subhajit",
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.accessToken).toBeTruthy()
    expect(body.refreshToken).toBeTruthy()
    expect(body.bootstrapState.authStatus).toBe("SIGNED_IN")
    expect(body.bootstrapState.onboardingCompleted).toBe(false)
  })

  it("stores the Google profile photo and returns it in bootstrap", async () => {
    const photoUrl = "https://example.test/avatar.png"
    const response = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: {
        idToken: `dev-google:subhajit@elaris.dev:Subhajit:${photoUrl}`,
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.bootstrapState.userPhotoUrl).toBe(photoUrl)
    expect(body.bootstrapState.userEmail).toBe("subhajit@elaris.dev")

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(body.accessToken),
    })

    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().userPhotoUrl).toBe(photoUrl)
  })

  it("rotates the session on refresh", async () => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")

    const response = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: {
        refreshToken: auth.refreshToken,
      },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.accessToken).not.toBe(auth.accessToken)
    expect(body.refreshToken).not.toBe(auth.refreshToken)
  })

  it("persists onboarding profile and requires all fields", async () => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")

    const invalid = await app.inject({
      method: "PUT",
      url: "/me/profile",
      headers: bearer(auth.accessToken),
      payload: {
        displayName: "Subhajit",
        partnerDisplayName: "",
        anniversaryDate: "2026-01-01",
      },
    })

    expect(invalid.statusCode).toBe(400)

    const valid = await app.inject({
      method: "PUT",
      url: "/me/profile",
      headers: bearer(auth.accessToken),
      payload: {
        displayName: "Subhajit",
        partnerDisplayName: "Ankita",
        anniversaryDate: "2026-01-01",
      },
    })

    expect(valid.statusCode).toBe(200)
    const body = valid.json()
    expect(body.onboardingCompleted).toBe(true)
    expect(body.userDisplayName).toBe("Subhajit")
    expect(body.partnerDisplayName).toBe("Ankita")
  })

  it("updates the signed-in user's profile name and propagates it to a paired partner", async () => {
    const { inviter, recipient } = await pairUsers()

    const invalid = await app.inject({
      method: "PUT",
      url: "/me/display-name",
      headers: bearer(inviter.accessToken),
      payload: { displayName: " " },
    })
    expect(invalid.statusCode).toBe(400)

    const update = await app.inject({
      method: "PUT",
      url: "/me/display-name",
      headers: bearer(inviter.accessToken),
      payload: { displayName: "Subhajit Kundu" },
    })
    expect(update.statusCode).toBe(200)
    expect(update.json().userDisplayName).toBe("Subhajit Kundu")

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().partnerDisplayName).toBe("Subhajit Kundu")
  })

  it("returns paired metadata in bootstrap", async () => {
    const { inviter } = await pairUsers()

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })

    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().pairedAt).toBeTruthy()
    expect(bootstrap.json().currentStreakDays).toBe(0)
    expect(bootstrap.json().wallpaperShortcutLinks).toEqual({
      "com.subhajit.mulberry.beta.dev": "https://www.icloud.com/shortcuts/dev-link",
    })
  })

  it("sends reaction pushes and coalesces counts per recipient", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "actor-token")
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const first = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })
    expect(first.statusCode).toBe(200)
    expect(first.json().heartCount).toBe(1)
    expect(first.json().hugCount).toBe(0)
    expect(first.json().kissCount).toBe(0)
    expect(first.json().smileCount).toBe(0)

    await eventually(() => pushSender.sentMessages.at(-1) != null)
    const firstPush = pushSender.sentMessages.at(-1)
    expect(firstPush?.data.type).toBe("REACTION")
    expect(firstPush?.tokens).toEqual(["recipient-token"])
    expect(firstPush?.android.collapseKey).toBe(`reaction-${inviter.pairSessionId}-${first.json().generation}-1`)
    expect((firstPush?.data as any).heartCount).toBe("1")
    expect((firstPush?.data as any).hugCount).toBe("0")
    expect((firstPush?.data as any).kissCount).toBe("0")
    expect((firstPush?.data as any).smileCount).toBe("0")

    const second = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "KISS" },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().heartCount).toBe(1)
    expect(second.json().hugCount).toBe(0)
    expect(second.json().kissCount).toBe(1)
    expect(second.json().smileCount).toBe(0)

    await eventually(() => pushSender.sentMessages.length >= 2)
    const secondPush = pushSender.sentMessages.at(-1)
    expect(secondPush?.data.type).toBe("REACTION")
    expect(secondPush?.tokens).toEqual(["recipient-token"])
    expect(secondPush?.android.collapseKey).toBe(`reaction-${inviter.pairSessionId}-${second.json().generation}-2`)
    expect((secondPush?.data as any).heartCount).toBe("1")
    expect((secondPush?.data as any).hugCount).toBe("0")
    expect((secondPush?.data as any).kissCount).toBe("1")
    expect((secondPush?.data as any).smileCount).toBe("0")
  })

  it("tells Mac tokens apart from the rest", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-phone", "IOS")
    await registerFcmToken(recipient.accessToken, "recipient-mac", "MACOS")

    await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })

    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0].tokens.sort()).toEqual(["recipient-mac", "recipient-phone"])
    expect(pushSender.sentMessages[0].macTokens).toEqual(["recipient-mac"])
  })

  it("starts the reactions Live Activity on an iPhone, then updates the one it shows", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-phone", "IOS")
    await registerFcmToken(recipient.accessToken, "recipient-mac", "MACOS")
    const tokens = await app.inject({
      method: "PUT",
      url: "/devices/live-activity",
      headers: bearer(recipient.accessToken),
      payload: { token: "recipient-phone", pushToStartToken: "start-token" },
    })
    expect(tokens.statusCode).toBe(204)

    await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })
    await eventually(() => pushSender.sentLiveActivities.length === 1)
    expect(pushSender.sentLiveActivities[0]).toEqual({
      token: "recipient-phone",
      liveActivityToken: "start-token",
      event: "start",
      partnerName: "Subhajit",
      contentState: { counts: { HEART: 1 }, latest: "HEART" },
      alert: { title: "Subhajit", body: "Sent you love ❤️" },
    })

    // The activity it started reports its own token.
    await app.inject({
      method: "PUT",
      url: "/devices/live-activity",
      headers: bearer(recipient.accessToken),
      payload: { token: "recipient-phone", activityPushToken: "activity-token" },
    })
    await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "KISS" },
    })
    await eventually(() => pushSender.sentLiveActivities.length === 2)
    expect(pushSender.sentLiveActivities[1]).toMatchObject({
      liveActivityToken: "activity-token",
      event: "update",
      contentState: { counts: { HEART: 1, KISS: 1 }, latest: "KISS" },
      alert: { title: "Subhajit", body: "Sent you kisses 💋" },
    })

    // An activity that has ended refuses the update, so a new one starts.
    pushSender.refusedLiveActivityTokens.add("activity-token")
    await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HUG" },
    })
    await eventually(() => pushSender.sentLiveActivities.length === 4)
    expect(pushSender.sentLiveActivities.slice(2).map((message) => [message.event, message.liveActivityToken])).toEqual([
      ["update", "activity-token"],
      ["start", "start-token"],
    ])
    const stored = await db.query<{ live_activity_token: string | null }>(
      "SELECT live_activity_token FROM device_tokens WHERE token = $1",
      ["recipient-phone"],
    )
    expect(stored.rows[0].live_activity_token).toBeNull()
  })

  it("keeps Live Activity tokens to the signed-in iPhone's own registration", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-android")

    const notIPhone = await app.inject({
      method: "PUT",
      url: "/devices/live-activity",
      headers: bearer(recipient.accessToken),
      payload: { token: "recipient-android", pushToStartToken: "start-token" },
    })
    expect(notIPhone.statusCode).toBe(404)

    await registerFcmToken(recipient.accessToken, "recipient-phone", "IOS")
    const someoneElses = await app.inject({
      method: "PUT",
      url: "/devices/live-activity",
      headers: bearer(inviter.accessToken),
      payload: { token: "recipient-phone", pushToStartToken: "start-token" },
    })
    expect(someoneElses.statusCode).toBe(404)

    const empty = await app.inject({
      method: "PUT",
      url: "/devices/live-activity",
      headers: bearer(recipient.accessToken),
      payload: { token: "recipient-phone", pushToStartToken: "" },
    })
    expect(empty.statusCode).toBe(400)
  })

  it("rate limits reaction sends per actor and pair session", async () => {
    const { inviter } = await pairUsers()

    for (let i = 0; i < 6; i += 1) {
      const ok = await app.inject({
        method: "POST",
        url: "/reactions/send",
        headers: bearer(inviter.accessToken),
        payload: { reactionType: "HEART" },
      })
      expect(ok.statusCode).toBe(200)
    }

    const limited = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })
    expect(limited.statusCode).toBe(429)
    expect(limited.json().message).toMatch(/too many reactions/i)

    const logged = await db.query<{ count: string }>(`SELECT COUNT(*) AS count FROM reaction_events`)
    expect(Number(logged.rows[0].count)).toBe(6)
  })

  it("logs each reaction with its sender, and keeps the log after the batch plays", async () => {
    const { inviter, recipient } = await pairUsers()

    for (const [sender, reactionType] of [
      [inviter, "HEART"],
      [inviter, "hug"],
      [recipient, "KISS"],
    ] as const) {
      const sent = await app.inject({
        method: "POST",
        url: "/reactions/send",
        headers: bearer(sender.accessToken),
        payload: { reactionType },
      })
      expect(sent.statusCode).toBe(200)
    }

    const playback = { generation: 1, deviceId: "recipient-phone" }
    for (const step of ["lease", "confirm"]) {
      const response = await app.inject({
        method: "POST",
        url: `/reactions/${step}`,
        headers: bearer(recipient.accessToken),
        payload: playback,
      })
      expect(response.statusCode).toBe(200)
    }

    const events = await db.query<{ pair_session_id: string; sender_user_id: string; reaction_type: string; sent_at: Date }>(
      `SELECT pair_session_id, sender_user_id, reaction_type, sent_at FROM reaction_events ORDER BY sent_at, reaction_type`,
    )
    expect(events.rows.map((row) => [row.sender_user_id, row.reaction_type])).toEqual([
      [inviter.userId, "HEART"],
      [inviter.userId, "HUG"],
      [recipient.userId, "KISS"],
    ])
    expect(events.rows.every((row) => row.pair_session_id === inviter.pairSessionId && row.sent_at)).toBe(true)
  })

  it("records the time zone the apps report, and each change to it", async () => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")
    const bootstrapIn = (timeZone?: string) =>
      app.inject({
        method: "GET",
        url: "/bootstrap",
        headers: { ...bearer(auth.accessToken), ...(timeZone ? { "x-time-zone": timeZone } : {}) },
      })
    const recorded = async () => {
      const user = await db.query<{ time_zone: string | null }>(`SELECT time_zone FROM users WHERE id = $1`, [auth.userId])
      const changes = await db.query<{ time_zone: string }>(
        `SELECT time_zone FROM user_time_zone_changes WHERE user_id = $1 ORDER BY changed_at`,
        [auth.userId],
      )
      return { current: user.rows[0].time_zone, changes: changes.rows.map((row) => row.time_zone) }
    }

    expect((await bootstrapIn()).statusCode).toBe(200)
    expect(await recorded()).toEqual({ current: null, changes: [] })

    expect((await bootstrapIn("Not/AZone")).statusCode).toBe(200)
    expect(await recorded()).toEqual({ current: null, changes: [] })

    const kolkata = canonicalTimeZone("Asia/Kolkata")
    expect((await bootstrapIn("Asia/Kolkata")).statusCode).toBe(200)
    expect((await bootstrapIn("Asia/Calcutta")).statusCode).toBe(200)
    expect(await recorded()).toEqual({ current: kolkata, changes: [kolkata] })

    expect((await bootstrapIn("America/New_York")).statusCode).toBe(200)
    expect((await bootstrapIn("Asia/Kolkata")).statusCode).toBe(200)
    expect(await recorded()).toEqual({ current: kolkata, changes: [kolkata, "America/New_York", kolkata] })
  })

  it("ignores the time zone header without a valid session", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: { ...bearer("not-a-session"), "x-time-zone": "Asia/Kolkata" },
    })
    expect(response.statusCode).toBe(401)
    const changes = await db.query<{ count: string }>(`SELECT COUNT(*) AS count FROM user_time_zone_changes`)
    expect(Number(changes.rows[0].count)).toBe(0)
  })

  it("leases and confirms reaction playback exactly once across devices", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const sent = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })
    expect(sent.statusCode).toBe(200)
    const generation = Number(sent.json().generation)
    expect(Number.isFinite(generation)).toBe(true)

    const leaseA = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation, deviceId: "device-a" },
    })
    expect(leaseA.statusCode).toBe(200)
    expect(leaseA.json().status).toBe("CLAIMED")

    const leaseB = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation, deviceId: "device-b" },
    })
    expect(leaseB.statusCode).toBe(200)
    expect(leaseB.json().status).toBe("LEASED_BY_OTHER")

    const confirmWrong = await app.inject({
      method: "POST",
      url: "/reactions/confirm",
      headers: bearer(recipient.accessToken),
      payload: { generation, deviceId: "device-b" },
    })
    expect(confirmWrong.statusCode).toBe(200)

    const confirmRight = await app.inject({
      method: "POST",
      url: "/reactions/confirm",
      headers: bearer(recipient.accessToken),
      payload: { generation, deviceId: "device-a" },
    })
    expect(confirmRight.statusCode).toBe(200)

    const leaseAfterConfirm = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation, deviceId: "device-a" },
    })
    expect(leaseAfterConfirm.statusCode).toBe(200)
    expect(leaseAfterConfirm.json().status).toBe("NO_PENDING")
  })

  it("returns the recipient's pending reaction batch until it is confirmed", async () => {
    const { inviter, recipient } = await pairUsers()

    const empty = await app.inject({
      method: "GET",
      url: "/reactions/pending",
      headers: bearer(recipient.accessToken),
    })
    expect(empty.statusCode).toBe(200)
    expect(empty.json().pending).toBeNull()

    for (const reactionType of ["HEART", "HEART", "SPARKLE"]) {
      const sent = await app.inject({
        method: "POST",
        url: "/reactions/send",
        headers: bearer(inviter.accessToken),
        payload: { reactionType },
      })
      expect(sent.statusCode).toBe(200)
    }

    const pending = await app.inject({
      method: "GET",
      url: "/reactions/pending",
      headers: bearer(recipient.accessToken),
    })
    expect(pending.statusCode).toBe(200)
    const batch = pending.json().pending
    expect(batch.heartCount).toBe(2)
    expect(batch.sparkleCount).toBe(1)
    expect(batch.kissCount).toBe(0)

    const senderView = await app.inject({
      method: "GET",
      url: "/reactions/pending",
      headers: bearer(inviter.accessToken),
    })
    expect(senderView.json().pending).toBeNull()

    const lease = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation: batch.generation, deviceId: "device-a" },
    })
    expect(lease.json().status).toBe("CLAIMED")
    await app.inject({
      method: "POST",
      url: "/reactions/confirm",
      headers: bearer(recipient.accessToken),
      payload: { generation: batch.generation, deviceId: "device-a" },
    })

    const played = await app.inject({
      method: "GET",
      url: "/reactions/pending",
      headers: bearer(recipient.accessToken),
    })
    expect(played.json().pending).toBeNull()
  })

  it("starts a new reaction generation when a new reaction arrives during an active lease", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const first = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "HEART" },
    })
    expect(first.statusCode).toBe(200)
    const firstGeneration = Number(first.json().generation)

    const lease = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation: firstGeneration, deviceId: "device-a" },
    })
    expect(lease.statusCode).toBe(200)
    expect(lease.json().status).toBe("CLAIMED")

    const second = await app.inject({
      method: "POST",
      url: "/reactions/send",
      headers: bearer(inviter.accessToken),
      payload: { reactionType: "KISS" },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().generation).toBe(firstGeneration + 1)
    expect(second.json().heartCount).toBe(0)
    expect(second.json().kissCount).toBe(1)

    const oldConfirm = await app.inject({
      method: "POST",
      url: "/reactions/confirm",
      headers: bearer(recipient.accessToken),
      payload: { generation: firstGeneration, deviceId: "device-a" },
    })
    expect(oldConfirm.statusCode).toBe(200)

    const nextLease = await app.inject({
      method: "POST",
      url: "/reactions/lease",
      headers: bearer(recipient.accessToken),
      payload: { generation: firstGeneration + 1, deviceId: "device-a" },
    })
    expect(nextLease.statusCode).toBe(200)
    expect(nextLease.json().status).toBe("CLAIMED")
  })

  it("uses custom profile photos before Google photo fallback", async () => {
    const { inviter, recipient } = await pairUsers()
    const upload = createImageUploadPayload()

    const response = await app.inject({
      method: "PUT",
      url: "/me/profile-photo",
      headers: {
        ...bearer(inviter.accessToken),
        "content-type": upload.contentType,
      },
      payload: upload.body,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().userPhotoUrl).toMatch(/^https:\/\/storage\.example\.test\/profile-photos\//)

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().partnerPhotoUrl).toBe(response.json().userPhotoUrl)
  })

  it("creates a six digit invite code", async () => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(auth.accessToken, "Subhajit", "Ankita", "2026-01-01")

    const response = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(auth.accessToken),
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.code).toMatch(/^\d{6}$/)
    expect(body.expiresAt).toBeTruthy()
  })

  it("returns only published wallpapers in stable cursor pages", async () => {
    await db.query(
      `
        INSERT INTO wallpapers (
          id,
          title,
          description,
          storage_path,
          thumbnail_path,
          preview_path,
          full_path,
          width,
          height,
          dominant_color,
          sort_order,
          published_at,
          created_at
        )
        VALUES
          ('wallpaper-a', 'A', 'First', 'a/original.webp', 'a/thumb.webp', 'a/preview.webp', 'a/full.webp', 1000, 1600, '#111111', 0, NOW(), '2026-01-01T00:00:03Z'),
          ('wallpaper-b', 'B', 'Second', 'b/original.webp', 'b/thumb.webp', 'b/preview.webp', 'b/full.webp', 1000, 1600, '#222222', 0, NOW(), '2026-01-01T00:00:02Z'),
          ('wallpaper-c', 'C', 'Third', 'c/original.webp', 'c/thumb.webp', 'c/preview.webp', 'c/full.webp', 1000, 1600, '#333333', 1, NOW(), '2026-01-01T00:00:01Z'),
          ('wallpaper-hidden', 'Hidden', 'Hidden', 'h/original.webp', 'h/thumb.webp', 'h/preview.webp', 'h/full.webp', 1000, 1600, '#444444', 0, NULL, '2026-01-01T00:00:04Z')
      `,
    )

    const firstPage = await app.inject({
      method: "GET",
      url: "/wallpapers?limit=2",
    })

    expect(firstPage.statusCode).toBe(200)
    expect(firstPage.json().items.map((item: { id: string }) => item.id)).toEqual([
      "wallpaper-a",
      "wallpaper-b",
    ])
    expect(firstPage.json().nextCursor).toBeTruthy()

    const secondPage = await app.inject({
      method: "GET",
      url: `/wallpapers?limit=2&cursor=${encodeURIComponent(firstPage.json().nextCursor)}`,
    })

    expect(secondPage.statusCode).toBe(200)
    expect(secondPage.json().items.map((item: { id: string }) => item.id)).toEqual([
      "wallpaper-c",
    ])
    expect(secondPage.json().nextCursor).toBeNull()
  })

  it("checks the admin password for the admin site", async () => {
    const wrong = await app.inject({ method: "GET", url: "/admin/session", headers: { "x-admin-password": "nope" } })
    expect(wrong.statusCode).toBe(401)

    const right = await app.inject({ method: "GET", url: "/admin/session", headers: adminHeaders })
    expect(right.statusCode).toBe(204)
  })

  it("publishes app version thresholds to Remote Config", async () => {
    const initial = await app.inject({ method: "GET", url: "/admin/app-versions", headers: adminHeaders })
    expect(initial.statusCode).toBe(200)
    expect(initial.json().policies.android).toEqual({ liveBuild: 0, recommendedBuild: 0, minimumBuild: 0 })
    expect(initial.json().message).toBe(
      "iOS: live 0, recommended 0, minimum 0. Android: live 0, recommended 0, minimum 0.",
    )

    const response = await patchVersions("android", { liveBuild: 6, recommendedBuild: 6, minimumBuild: 4, confirm: true })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.policies.android).toEqual({ liveBuild: 6, recommendedBuild: 6, minimumBuild: 4 })
    expect(body.policies.ios).toEqual({ liveBuild: 0, recommendedBuild: 0, minimumBuild: 0 })
    expect(body.changed).toEqual(["liveBuild", "recommendedBuild", "minimumBuild"])
    expect(body.message).toContain("Updated Android: live 0 → 6, recommended 0 → 6, minimum 0 → 4.")
    expect(body.message).toContain("Android builds below 4 must update")
    expect(body.history.map((change: { description: string }) => change.description)).toEqual([
      "Android live 0 → 6, recommended 0 → 6, minimum 0 → 4",
    ])
    expect(remoteConfig.template.parameterGroups["App versions"].parameters.min_build_android).toMatchObject({
      defaultValue: { value: "4" },
      valueType: "NUMBER",
    })
  })

  it("changes only the app version values sent", async () => {
    await patchVersions("ios", { liveBuild: 6, recommendedBuild: 5 })

    const response = await patchVersions("ios", { recommendedBuild: "6" })

    expect(response.statusCode).toBe(200)
    expect(response.json().policy).toEqual({ liveBuild: 6, recommendedBuild: 6, minimumBuild: 0 })
    expect(response.json().changed).toEqual(["recommendedBuild"])
    expect(response.json().message).toContain("iOS builds below 6 are asked to update.")

    const again = await patchVersions("ios", { recommendedBuild: 6 })
    expect(again.json().message).toBe("Nothing changed: iOS is already live 6, recommended 6, minimum 0.")
    expect(remoteConfig.versions).toHaveLength(2)
  })

  it("asks for confirmation before raising a minimum", async () => {
    await patchVersions("android", { liveBuild: 6, recommendedBuild: 6 })

    const unconfirmed = await patchVersions("android", { minimumBuild: 5 })

    expect(unconfirmed.statusCode).toBe(409)
    expect(unconfirmed.json()).toMatchObject({
      code: "CONFIRMATION_REQUIRED",
      current: { minimumBuild: 0 },
      proposed: { minimumBuild: 5 },
    })
    expect(unconfirmed.json().message).toContain('resend with "confirm": true')
    expect(remoteConfig.template.parameterGroups["App versions"].parameters.min_build_android).toBeUndefined()

    expect((await patchVersions("android", { minimumBuild: 5, confirm: true })).statusCode).toBe(200)
    // Lowering a minimum unblocks builds, so it needs no confirmation.
    expect((await patchVersions("android", { minimumBuild: 2 })).statusCode).toBe(200)
  })

  it("updates an app version parameter where the console left it", async () => {
    remoteConfig.template = {
      ...remoteConfig.template,
      parameters: { min_build_ios: { defaultValue: { value: "2" }, valueType: "NUMBER" } },
    }

    const response = await patchVersions("ios", { liveBuild: 6, recommendedBuild: 5, minimumBuild: 3, confirm: true })

    expect(response.statusCode).toBe(200)
    expect(remoteConfig.template.parameters.min_build_ios.defaultValue).toEqual({ value: "3" })
    expect(remoteConfig.template.parameterGroups["App versions"].parameters.min_build_ios).toBeUndefined()
  })

  it("turns away app builds below their platform's minimum", async () => {
    await patchVersions("android", { liveBuild: 6, recommendedBuild: 6, minimumBuild: 5, confirm: true })
    const health = (headers: Record<string, string>) => app.inject({ method: "GET", url: "/health", headers })

    const old = await health({ "x-app-platform": "android", "x-app-build": "4" })
    expect(old.statusCode).toBe(426)
    expect(old.json()).toMatchObject({ code: "UPDATE_REQUIRED" })

    expect((await health({ "x-app-platform": "android", "x-app-build": "5" })).statusCode).toBe(200)
    expect((await health({ "x-app-platform": "ios", "x-app-build": "4" })).statusCode).toBe(200)
    expect((await health({ "x-app-platform": "macos", "x-app-build": "1" })).statusCode).toBe(200)
    expect((await health({})).statusCode).toBe(200)
  })

  it("explains rejected app version changes", async () => {
    const aboveLive = await patchVersions("android", { liveBuild: 6, recommendedBuild: 60 })
    expect(aboveLive.statusCode).toBe(400)
    expect(aboveLive.json()).toMatchObject({ code: "INVALID_APP_VERSIONS", proposed: { recommendedBuild: 60 } })
    expect(aboveLive.json().message).toContain("can't be above the live build (6)")

    const misspelt = await patchVersions("android", { minBuild: 5 })
    expect(misspelt.statusCode).toBe(400)
    expect(misspelt.json().message).toBe('Unknown field "minBuild". Use liveBuild, recommendedBuild, minimumBuild, confirm.')

    const notANumber = await patchVersions("android", { liveBuild: "six" })
    expect(notANumber.json().message).toBe('"liveBuild" must be a whole number from 0 to 2100000000, not "six".')

    const empty = await patchVersions("android", {})
    expect(empty.json().message).toContain("Nothing to change.")

    const platform = await patchVersions("mac", { liveBuild: 1 })
    expect(platform.statusCode).toBe(404)
    expect(platform.json().message).toBe('Unknown platform "mac". Use one of: ios, android.')

    const noPassword = await app.inject({ method: "GET", url: "/admin/app-versions" })
    expect(noPassword.statusCode).toBe(401)
    expect(noPassword.json().message).toBe("Send the admin password in the x-admin-password header")

    expect(remoteConfig.versions).toHaveLength(0)
  })

  function patchVersions(platform: string, payload: Record<string, unknown>) {
    return app.inject({ method: "PATCH", url: `/admin/app-versions/${platform}`, headers: adminHeaders, payload })
  }

  it("requires the admin password for wallpaper admin routes", async () => {
    const response = await app.inject({
      method: "PATCH",
      url: "/admin/wallpapers/missing",
      payload: {
        title: "Updated",
      },
    })

    expect(response.statusCode).toBe(401)
  })

  it("uploads a wallpaper and stores generated variants", async () => {
    const multipart = createMultipartPayload({
      title: "Mulberry Glow",
      description: "Dark red abstract waves",
      sortOrder: "3",
      published: "true",
      fileName: "wallpaper.png",
      contentType: "image/png",
      fileBody: Buffer.from("fake image"),
    })

    const response = await app.inject({
      method: "POST",
      url: "/admin/wallpapers",
      headers: {
        "x-admin-password": "admin-password",
        "content-type": multipart.contentType,
      },
      payload: multipart.body,
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.title).toBe("Mulberry Glow")
    expect(body.thumbnailUrl).toContain("/thumbnail.webp")

    const rows = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM wallpapers")
    expect(rows.rows[0].count).toBe("1")
  })

  it("lists unpublished wallpapers for admin and supports publish updates", async () => {
    await db.query(
      `
        INSERT INTO wallpapers (
          id,
          title,
          description,
          storage_path,
          thumbnail_path,
          preview_path,
          full_path,
          width,
          height,
          dominant_color,
          sort_order,
          published_at
        )
        VALUES ('draft-wallpaper', 'Draft', 'Draft wallpaper', 'd/original.webp', 'd/thumb.webp', 'd/preview.webp', 'd/full.webp', 1000, 1600, '#111111', 7, NULL)
      `,
    )

    const adminList = await app.inject({
      method: "GET",
      url: "/admin/wallpapers",
      headers: {
        "x-admin-password": "admin-password",
      },
    })

    expect(adminList.statusCode).toBe(200)
    expect(adminList.json().items[0].published).toBe(false)

    const update = await app.inject({
      method: "PATCH",
      url: "/admin/wallpapers/draft-wallpaper",
      headers: {
        "x-admin-password": "admin-password",
      },
      payload: {
        title: "Published Draft",
        published: true,
      },
    })

    expect(update.statusCode).toBe(200)
    expect(update.json().title).toBe("Published Draft")
  })

  it("requires confirmation to delete a wallpaper and retains its storage assets", async () => {
    await db.query(
      `
        INSERT INTO wallpapers (
          id,
          title,
          description,
          storage_path,
          thumbnail_path,
          preview_path,
          full_path,
          width,
          height,
          dominant_color,
          sort_order,
          published_at
        )
        VALUES ('delete-wallpaper', 'Delete me', 'To be removed', 'x/original.webp', 'x/thumb.webp', 'x/preview.webp', 'x/full.webp', 1000, 1600, '#111111', 0, NOW())
      `,
    )

    const response = await app.inject({
      method: "DELETE",
      url: "/admin/wallpapers/delete-wallpaper",
      headers: {
        "x-admin-password": "admin-password",
      },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe("CONFIRMATION_REQUIRED")
    expect(wallpaperStorage.removedPaths).toEqual([])
    const confirmed = await app.inject({ method: "DELETE", url: "/admin/wallpapers/delete-wallpaper",
      headers: { "x-admin-password": "admin-password" }, payload: { confirm: true } })
    expect(confirmed.statusCode).toBe(200)
    const rows = await db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM wallpapers WHERE id = 'delete-wallpaper'",
    )
    expect(rows.rows[0].count).toBe("0")
    expect(wallpaperStorage.removedPaths).toEqual([])
  })

  it("redeems and accepts an invite into a paired session", async () => {
    const inviterPhoto = "https://example.test/subhajit.png"
    const recipientPhoto = "https://example.test/ankita.png"
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit", inviterPhoto)
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()

    const recipient = await signIn("ankita@elaris.dev", "Ankita", recipientPhoto)
    await completeProfile(recipient.accessToken, "Ankita", "Subhajit", "2026-01-01")
    const redeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: invite.code,
      },
    })

    expect(redeem.statusCode).toBe(200)
    expect(redeem.json().status).toBe("REDEEMED")

    const accept = await app.inject({
      method: "POST",
      url: `/invites/${invite.inviteId}/accept`,
      headers: bearer(recipient.accessToken),
    })

    expect(accept.statusCode).toBe(200)
    expect(accept.json().pairSessionId).toBeTruthy()
    expect(accept.json().bootstrapState.pairingStatus).toBe("PAIRED")
    expect(accept.json().bootstrapState.partnerPhotoUrl).toBe(inviterPhoto)

    const inviterBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(inviterBootstrap.statusCode).toBe(200)
    expect(inviterBootstrap.json().partnerPhotoUrl).toBe(recipientPhoto)
  })

  it("pushes a pairing confirmation to the inviter when the invitee accepts", async () => {
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    await registerFcmToken(inviter.accessToken, "inviter-token")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()

    const recipient = await signIn("ankita@elaris.dev", "Ankita")
    await completeProfile(recipient.accessToken, "Ankita", "Subhajit", "2026-01-01")
    await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: { code: invite.code },
    })
    const accept = await app.inject({
      method: "POST",
      url: `/invites/${invite.inviteId}/accept`,
      headers: bearer(recipient.accessToken),
    })

    expect(accept.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0]).toMatchObject({
      tokens: ["inviter-token"],
      data: {
        type: "PAIRING_CONFIRMED",
        pairSessionId: accept.json().pairSessionId,
        actorUserId: recipient.userId,
        actorDisplayName: "Ankita",
      },
      android: {
        priority: "high",
        collapseKey: `pairing-${accept.json().pairSessionId}`,
        ttlMs: 60_000,
      },
    })
  })

  it("sends a debug pairing confirmation push to the paired peer", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const response = await app.inject({
      method: "POST",
      url: "/debug/pairing-confirmation-push",
      headers: bearer(inviter.accessToken),
    })

    expect(response.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0]).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PAIRING_CONFIRMED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
      },
    })
  })

  it("does not push partner visibility when a user first reports they can see drawings", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const response = await app.inject({
      method: "PUT",
      url: "/me/wallpaper-status",
      headers: bearer(inviter.accessToken),
      payload: {
        wallpaperSyncEnabled: true,
        wallpaperSelectedOnHome: true,
        wallpaperSelectedOnLock: false,
      },
    })

    expect(response.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pushSender.sentMessages).toHaveLength(0)
  })

  it("mirrors Android wallpaper status into aggregate partner presence without changing legacy bootstrap", async () => {
    const { inviter, recipient } = await pairUsers()

    const response = await app.inject({
      method: "PUT",
      url: "/me/wallpaper-status",
      headers: bearer(inviter.accessToken),
      payload: {
        wallpaperSyncEnabled: true,
        wallpaperSelectedOnHome: false,
        wallpaperSelectedOnLock: true,
      },
    })
    expect(response.statusCode).toBe(200)

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().partnerWallpaperStatus).toMatchObject({
      wallpaperSyncEnabled: true,
      wallpaperSelectedOnHome: false,
      wallpaperSelectedOnLock: true,
      canSeeLatestDrawings: true,
    })
    expect(bootstrap.json().partnerPresence).toMatchObject({
      canSeeLatestDrawings: true,
      surfaces: [
        {
          surfaceType: "ANDROID_WALLPAPER",
          deviceInstanceId: "android-wallpaper",
          configured: true,
          enabled: true,
          canSeeLatestDrawings: true,
          hasEverBeenAbleToSee: true,
        },
      ],
    })
    expect(bootstrap.json().partnerPresence.surfaces[0].details).toMatchObject({
      wallpaperSyncEnabled: true,
      wallpaperSelectedOnHome: false,
      wallpaperSelectedOnLock: true,
    })
  })

  it("records macOS overlay presence separately from Android wallpaper status", async () => {
    const { inviter, recipient } = await pairUsers()

    const response = await app.inject({
      method: "PUT",
      url: "/me/presence-surfaces/MACOS_OVERLAY",
      headers: bearer(inviter.accessToken),
      payload: {
        deviceInstanceId: "macbook-pro",
        configured: true,
        enabled: true,
        canSeeLatestDrawings: false,
        details: {
          selectedDisplayName: "Built-in Display",
          overlayVisible: true,
        },
      },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().ownPresence).toMatchObject({
      canSeeLatestDrawings: false,
      surfaces: [
        {
          surfaceType: "MACOS_OVERLAY",
          deviceInstanceId: "macbook-pro",
          configured: true,
          enabled: true,
          canSeeLatestDrawings: false,
          hasEverBeenAbleToSee: false,
        },
      ],
    })

    const peerBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(peerBootstrap.statusCode).toBe(200)
    expect(peerBootstrap.json().partnerWallpaperStatus).toBeNull()
    expect(peerBootstrap.json().partnerPresence.surfaces).toEqual([
      expect.objectContaining({
        surfaceType: "MACOS_OVERLAY",
        deviceInstanceId: "macbook-pro",
        configured: true,
        enabled: true,
        canSeeLatestDrawings: false,
      }),
    ])
  })

  it("tracks iOS Shortcut visibility without claiming Android wallpaper selection", async () => {
    const { inviter, recipient } = await pairUsers()
    for (const enabled of [true, false]) {
      const response = await app.inject({
        method: "PUT",
        url: "/me/presence-surfaces/IOS_SHORTCUT",
        headers: bearer(inviter.accessToken),
        payload: {
          deviceInstanceId: "iphone-test",
          configured: true,
          enabled,
          canSeeLatestDrawings: enabled,
          details: { lastCompletedRevision: 12, notificationPermissionGranted: enabled },
        },
      })
      expect(response.statusCode).toBe(200)
      const peer = await app.inject({
        method: "GET",
        url: "/bootstrap",
        headers: bearer(recipient.accessToken),
      })
      expect(peer.json().partnerWallpaperStatus).toBeNull()
      expect(peer.json().partnerPresence).toMatchObject({
        canSeeLatestDrawings: enabled,
        surfaces: [{
          surfaceType: "IOS_SHORTCUT",
          deviceInstanceId: "iphone-test",
          configured: true,
          enabled,
          canSeeLatestDrawings: enabled,
          hasEverBeenAbleToSee: true,
        }],
      })
    }
  })

  it("pushes partner visibility after the user loses and regains drawing visibility", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const initial = await app.inject({
      method: "PUT",
      url: "/me/wallpaper-status",
      headers: bearer(inviter.accessToken),
      payload: {
        wallpaperSyncEnabled: true,
        wallpaperSelectedOnHome: true,
        wallpaperSelectedOnLock: false,
      },
    })
    expect(initial.statusCode).toBe(200)

    const lost = await app.inject({
      method: "PUT",
      url: "/me/wallpaper-status",
      headers: bearer(inviter.accessToken),
      payload: {
        wallpaperSyncEnabled: false,
        wallpaperSelectedOnHome: true,
        wallpaperSelectedOnLock: false,
      },
    })
    expect(lost.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0]).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PARTNER_VISIBILITY_CHANGED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
        canSeeLatestDrawings: "false",
        wallpaperSyncEnabled: "false",
        wallpaperSelectedOnHome: "true",
        wallpaperSelectedOnLock: "false",
      },
    })

    const regained = await app.inject({
      method: "PUT",
      url: "/me/wallpaper-status",
      headers: bearer(inviter.accessToken),
      payload: {
        wallpaperSyncEnabled: true,
        wallpaperSelectedOnHome: false,
        wallpaperSelectedOnLock: true,
      },
    })
    expect(regained.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 2)
    expect(pushSender.sentMessages[1]).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PARTNER_VISIBILITY_CHANGED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
        canSeeLatestDrawings: "true",
        wallpaperSyncEnabled: "true",
        wallpaperSelectedOnHome: "false",
        wallpaperSelectedOnLock: "true",
      },
    })
  })

  it("pushes a changed anniversary to every device in the pair", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerFcmToken(inviter.accessToken, "inviter-mac", "MACOS")
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const update = await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-02-14")
    expect(update.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    const message = pushSender.sentMessages[0]
    expect([...message.tokens].sort()).toEqual(["inviter-mac", "inviter-phone", "recipient-token"])
    expect(message.macTokens).toEqual(["inviter-mac"])
    expect(message.data).toEqual({
      type: "ANNIVERSARY_CHANGED",
      pairSessionId: inviter.pairSessionId,
      actorUserId: inviter.userId,
      anniversaryDate: "2026-02-14",
    })
    expect(message.android).toEqual({
      priority: "high",
      collapseKey: `anniversary-${inviter.pairSessionId}`,
      ttlMs: 24 * 60 * 60 * 1_000,
    })
  })

  it("reloads the pair's Apple widgets after an anniversary change", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerFcmToken(recipient.accessToken, "recipient-mac", "MACOS")
    await registerFcmToken(recipient.accessToken, "recipient-android")
    expect((await registerWidgetToken(inviter.accessToken, "inviter-phone", "ABCDEF0123456789AB", "com.subhajit.mulberry.beta.dev", "sandbox")).statusCode).toBe(204)
    expect((await registerWidgetToken(recipient.accessToken, "recipient-mac", "0123456789abcdef01", "com.subhajit.mulberry.beta", "production")).statusCode).toBe(204)
    // Android has no WidgetKit.
    expect((await registerWidgetToken(recipient.accessToken, "recipient-android", "0123456789abcdef02", "com.subhajit.mulberry.beta", "production")).statusCode).toBe(404)

    const update = await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-02-14")
    expect(update.statusCode).toBe(200)
    await eventually(() => widgetSender.sent.length === 2)
    expect(pushSender.sentMessages[0].data.type).toBe("ANNIVERSARY_CHANGED")
    expect([...widgetSender.sent].sort((a, b) => a.token.localeCompare(b.token))).toEqual([
      { token: "0123456789abcdef01", bundleId: "com.subhajit.mulberry.beta", environment: "production" },
      { token: "abcdef0123456789ab", bundleId: "com.subhajit.mulberry.beta.dev", environment: "sandbox" },
    ])
  })

  it("forgets a widget token APNs no longer knows", async () => {
    const { inviter } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerWidgetToken(inviter.accessToken, "inviter-phone", "abcdef0123456789ab", "com.subhajit.mulberry.beta", "production")
    widgetSender.result = "unregistered"

    await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-02-14")
    await eventually(() => widgetSender.sent.length === 1)
    await eventually(async () => {
      const rows = await db.query<{ widget_push_token: string | null }>(
        "SELECT widget_push_token FROM device_tokens WHERE token = 'inviter-phone'",
      )
      return rows.rows[0]?.widget_push_token === null
    })
  })

  it("rejects malformed widget push registrations", async () => {
    const { inviter } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    expect((await registerWidgetToken(inviter.accessToken, "inviter-phone", "not-hex!", "com.subhajit.mulberry.beta", "production")).statusCode).toBe(400)
    expect((await registerWidgetToken(inviter.accessToken, "inviter-phone", "abcdef0123456789ab", "bad bundle/id", "production")).statusCode).toBe(400)
    const environment = await app.inject({
      method: "PUT",
      url: "/devices/widget-push",
      headers: bearer(inviter.accessToken),
      payload: { token: "inviter-phone", widgetPushToken: "abcdef0123456789ab", bundleId: "com.subhajit.mulberry.beta", apnsEnvironment: "staging" },
    })
    expect(environment.statusCode).toBe(400)
    expect((await registerWidgetToken(inviter.accessToken, "unknown-token", "abcdef0123456789ab", "com.subhajit.mulberry.beta", "production")).statusCode).toBe(404)
  })

  it("pushes a changed anniversary sent with a partner photo", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const upload = createImageUploadPayload({ partnerDisplayName: "Ankita", anniversaryDate: "2026-03-08" })
    const update = await app.inject({
      method: "PUT",
      url: "/me/partner-profile-with-photo",
      headers: {
        ...bearer(inviter.accessToken),
        "content-type": upload.contentType,
      },
      payload: upload.body,
    })
    expect(update.statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0]).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "ANNIVERSARY_CHANGED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        anniversaryDate: "2026-03-08",
      },
    })
  })

  it("pushes nothing when the anniversary stays the same", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const update = await updatePartnerProfile(inviter.accessToken, "Ankita Nandi", "2026-01-01")
    expect(update.statusCode).toBe(200)
    expect(update.json().partnerDisplayName).toBe("Ankita Nandi")
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pushSender.sentMessages).toEqual([])
  })

  it("pushes no anniversary change while unpaired", async () => {
    const auth = await signIn("subhajit-unpaired-anniversary@elaris.dev", "Subhajit")
    await completeProfile(auth.accessToken, "Subhajit", "Ankita", "2026-01-01")
    await registerFcmToken(auth.accessToken, "unpaired-token")

    const update = await updatePartnerProfile(auth.accessToken, "Ankita", "2026-02-14")
    expect(update.statusCode).toBe(200)
    expect(update.json().anniversaryDate).toBe("2026-02-14")
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(pushSender.sentMessages).toEqual([])
  })

  it("pushes a pairing disconnected to the peer when a user disconnects", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const disconnect = await app.inject({
      method: "POST",
      url: "/pairing/disconnect",
      headers: bearer(inviter.accessToken),
    })

    expect(disconnect.statusCode).toBe(200)
    // An unpair also sends the pair's devices a silent PAIR_ENDED, in no fixed order.
    await eventually(() => pushSender.sentMessages.some((message) => message.data.type === "PAIRING_DISCONNECTED"))
    expect(pushSender.sentMessages.find((message) => message.data.type === "PAIRING_DISCONNECTED")).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PAIRING_DISCONNECTED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
      },
      android: {
        priority: "high",
        collapseKey: `pairing-${inviter.pairSessionId}`,
        ttlMs: 60_000,
      },
    })
  })

  it("sends a debug pairing disconnected push to the paired peer", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")

    const response = await app.inject({
      method: "POST",
      url: "/debug/pairing-disconnected-push",
      headers: bearer(inviter.accessToken),
    })

    expect(response.statusCode).toBe(200)
    // An unpair also sends the pair's devices a silent PAIR_ENDED, in no fixed order.
    await eventually(() => pushSender.sentMessages.some((message) => message.data.type === "PAIRING_DISCONNECTED"))
    expect(pushSender.sentMessages.find((message) => message.data.type === "PAIRING_DISCONNECTED")).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PAIRING_DISCONNECTED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
      },
    })
  })

  it("leaves the debug routes out when they are turned off, as in production", async () => {
    const pool = new (newDb({ autoCreateForeignKeyIndices: true }).adapters.createPg().Pool)()
    await runMigrations(pool)
    const productionApp = await createApp({
      db: {
        query: pool.query.bind(pool),
        transaction: async (fn) => fn({ query: pool.query.bind(pool) }),
        end: async () => {
          await pool.end()
        },
      },
      pushSender,
      config: {
        port: 8080,
        databaseUrl: "postgres://unused",
        googleClientId: "",
        googleAllowedClientIds: [],
        allowDevGoogleTokens: true,
        enableDebugRoutes: false,
      },
    })
    try {
      const auth = await productionApp.inject({
        method: "POST",
        url: "/auth/google",
        payload: { idToken: "dev-google:subhajit@elaris.dev:Subhajit" },
      })
      for (const url of [
        "/debug/pairing-confirmation-push",
        "/debug/pairing-disconnected-push",
        "/debug/streak/clear-activity-day",
      ]) {
        const response = await productionApp.inject({
          method: "POST",
          url,
          headers: bearer(auth.json().accessToken),
          payload: {},
        })
        expect(response.statusCode).toBe(404)
      }
    } finally {
      await productionApp.close()
    }
  })

  it("initializes per-user draw reminders when pairing is created", async () => {
    const { inviter, recipient } = await pairUsers()

    const reminders = await db.query<{ user_id: string }>(
      `
      SELECT user_id
      FROM draw_reminders
      WHERE pair_session_id = $1
      ORDER BY user_id ASC
      `,
      [inviter.pairSessionId],
    )

    expect(reminders.rows.map((row) => row.user_id).sort()).toEqual(
      [inviter.userId, recipient.userId].sort(),
    )
  })

  it("resets the user's draw reminder schedule when they finish a stroke", async () => {
    const { inviter } = await pairUsers()

    const before = await db.query<{ due_at: string | Date; reminder_count: number }>(
      `
      SELECT due_at, reminder_count
      FROM draw_reminders
      WHERE pair_session_id = $1 AND user_id = $2
      LIMIT 1
      `,
      [inviter.pairSessionId, inviter.userId],
    )
    expect(before.rows[0]).toBeTruthy()
    expect(before.rows[0].reminder_count).toBe(0)
    const beforeDue = new Date(before.rows[0].due_at).getTime()

    const socket = await app.injectWS("/canvas/sync")
    socket.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(socket)
    socket.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "draw-reminder-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("draw-reminder-op-1", "draw-reminder-stroke-1", 1, 2),
          {
            clientOperationId: "draw-reminder-op-2",
            type: "FINISH_STROKE",
            strokeId: "draw-reminder-stroke-1",
            payload: {},
            clientCreatedAt: new Date().toISOString(),
          },
        ],
      }),
    )
    await nextWsJson(socket)
    socket.close()

    const after = await db.query<{ due_at: string | Date; reminder_count: number }>(
      `
      SELECT due_at, reminder_count
      FROM draw_reminders
      WHERE pair_session_id = $1 AND user_id = $2
      LIMIT 1
      `,
      [inviter.pairSessionId, inviter.userId],
    )
    expect(after.rows[0]).toBeTruthy()
    expect(after.rows[0].reminder_count).toBe(0)
    const afterDue = new Date(after.rows[0].due_at).getTime()
    expect(afterDue).toBeGreaterThan(beforeDue)
  })

  it("relays live stroke points in four database round trips and answers a resent batch without a revision gap", async () => {
    const { inviter, recipient } = await pairUsers()
    const sender = await app.injectWS("/canvas/sync")
    const partner = await app.injectWS("/canvas/sync")
    for (const [socket, user] of [[sender, inviter], [partner, recipient]] as const) {
      socket.send(JSON.stringify({
        type: "HELLO",
        accessToken: user.accessToken,
        pairSessionId: user.pairSessionId,
        lastAppliedServerRevision: 0,
      }))
      expect((await nextWsJson(socket)).type).toBe("READY")
    }
    type LiveTestOperation =
      | ReturnType<typeof addStrokeOperation>
      | ReturnType<typeof appendPointsOperation>
      | ReturnType<typeof finishStrokeOperation>
    const sendBatch = async (batchId: string, operations: LiveTestOperation[]) => {
      const partnerMessage = nextWsJson(partner)
      const senderMessages = nextNWsJson(sender, 2)
      sender.send(JSON.stringify({ type: "CLIENT_OP_BATCH", batchId, clientCreatedAt: new Date().toISOString(), operations }))
      const [ack] = await senderMessages
      return { ack, relayed: await partnerMessage }
    }
    const revisionsOf = (message: { operations?: Array<{ serverRevision: number }> }) =>
      (message.operations ?? []).map((operation) => operation.serverRevision)

    // The pair's first operation creates its snapshot row.
    const first = await sendBatch("live-1", [addStrokeOperation("live-op-1", "live-stroke", 1, 1)])
    expect(first.ack.type).toBe("ACK_BATCH")

    const points = [
      appendPointsOperation("live-op-2", "live-stroke", [{ x: 2, y: 2 }]),
      appendPointsOperation("live-op-3", "live-stroke", [{ x: 3, y: 3 }]),
    ]
    const { result: second, roundTrips } = await countRoundTrips(() => sendBatch("live-2", points))

    expect(roundTrips).toBe(4)
    const firstRevision = revisionsOf(first.ack)[0]
    expect(revisionsOf(second.ack)).toEqual([firstRevision + 1, firstRevision + 2])
    expect(second.relayed.type).toBe("SERVER_OP_BATCH")
    expect(revisionsOf(second.relayed)).toEqual([firstRevision + 1, firstRevision + 2])

    // A batch resent after a lost acknowledgement gets its stored revisions back and uses none.
    const resent = await sendBatch("live-2-again", points)
    expect(resent.ack.type).toBe("ACK_BATCH")
    expect(revisionsOf(resent.ack)).toEqual([firstRevision + 1, firstRevision + 2])
    const next = await sendBatch("live-3", [appendPointsOperation("live-op-4", "live-stroke", [{ x: 4, y: 4 }])])
    expect(revisionsOf(next.ack)).toEqual([firstRevision + 3])

    // Finishing the stroke still builds it, from every point, into the snapshot.
    await sendBatch("live-4", [finishStrokeOperation("live-op-5", "live-stroke")])
    sender.close()
    partner.close()
    const snapshot = await app.inject({ method: "GET", url: "/canvas/snapshot", headers: bearer(inviter.accessToken) })
    expect(snapshot.json().latestRevision).toBe(firstRevision + 4)
    expect(snapshot.json().snapshot.strokes[0].points).toEqual([{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }, { x: 4, y: 4 }])
  })

  it("answers the wallpaper downloads and a reaction in few database round trips", async () => {
    const { inviter, recipient } = await pairUsers()
    const drawn = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "wallpaper-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [addStrokeOperation("wallpaper-op-1", "wallpaper-stroke", 1, 1), finishStrokeOperation("wallpaper-op-2", "wallpaper-stroke")],
      },
    })
    expect(drawn.statusCode).toBe(200)
    // Let the canvas update push from the drawing go out, so its queries aren't counted below.
    await new Promise((resolve) => setTimeout(resolve, 50))

    const snapshot = await countRoundTrips(() =>
      app.inject({ method: "GET", url: "/canvas/snapshot", headers: bearer(recipient.accessToken) }))
    expect(snapshot.result.statusCode).toBe(200)
    expect(snapshot.roundTrips).toBe(2)
    const tail = await countRoundTrips(() =>
      app.inject({ method: "GET", url: `/canvas/ops?afterRevision=${snapshot.result.json().snapshotRevision}`, headers: bearer(recipient.accessToken) }))
    expect(tail.result.statusCode).toBe(200)
    expect(tail.roundTrips).toBe(2)

    const reaction = await countRoundTrips(async () => {
      const sent = await app.inject({ method: "POST", url: "/reactions/send", headers: bearer(inviter.accessToken), payload: { reactionType: "HUG" } })
      await new Promise((resolve) => setTimeout(resolve, 50))
      return sent
    })
    expect(reaction.result.statusCode).toBe(200)
    // Session and pair, BEGIN, rate limit (read, write), the event, the inbox, COMMIT; then the
    // push looks up the partner's devices for the reaction and for its Live Activity.
    expect(reaction.roundTrips).toBe(9)
    const pending = await countRoundTrips(() =>
      app.inject({ method: "GET", url: "/reactions/pending", headers: bearer(recipient.accessToken) }))
    expect(pending.result.json().pending).toMatchObject({ hugCount: 1 })
    expect(pending.roundTrips).toBe(2)
  })

  it("dispatches draw reminder pushes to the idle user and reschedules with backoff", async () => {
    const memoryDb = newDb({
      autoCreateForeignKeyIndices: true,
    })
    const adapter = memoryDb.adapters.createPg()
    const pool = new adapter.Pool()
    await runMigrations(pool)
    const localDb: Database = {
      query: pool.query.bind(pool),
      transaction: async (fn) => {
        await pool.query("BEGIN")
        try {
          const result = await fn({ query: pool.query.bind(pool) })
          await pool.query("COMMIT")
          return result
        } catch (error) {
          await pool.query("ROLLBACK")
          throw error
        }
      },
      end: async () => {
        await pool.end()
      },
    }

    const sender = new RecordingPushSender()
    const dispatch = new PushDispatchService(localDb, sender, {
      debounceMs: 0,
      canvasNudgePollIntervalMs: 1_000_000,
      drawReminderPollIntervalMs: 10,
      drawReminderTtlMs: 60_000,
      drawReminderMaxBackoffDays: 7,
    })

    const pairSessionId = "pair-1"
    const userOneId = "user-1"
    const userTwoId = "user-2"

    await localDb.query(
      `
      INSERT INTO users (id, google_subject, email)
      VALUES ($1, $2, $3), ($4, $5, $6)
      `,
      [userOneId, "sub-1", "one@example.test", userTwoId, "sub-2", "two@example.test"],
    )
    await localDb.query(
      `
      INSERT INTO user_profiles (user_id, display_name, partner_display_name)
      VALUES ($1, $2, $3), ($4, $5, $6)
      `,
      [userOneId, "One", "Two", userTwoId, "Two", "One"],
    )
    await localDb.query(
      `
      INSERT INTO pair_sessions (id, user_one_id, user_two_id)
      VALUES ($1, $2, $3)
      `,
      [pairSessionId, userOneId, userTwoId],
    )
    await localDb.query(
      `
      INSERT INTO device_tokens (id, user_id, token, platform, app_environment)
      VALUES ($1, $2, $3, 'ANDROID', 'dev')
      `,
      ["token-1", userOneId, "user-one-token"],
    )

    await localDb.query(
      `
      INSERT INTO draw_reminders (pair_session_id, user_id, last_draw_at, reminder_count, due_at)
      VALUES ($1, $2, NOW(), 0, NOW())
      `,
      [pairSessionId, userOneId],
    )

    await eventually(() => sender.sentMessages.some((msg) => msg.data.type === "DRAW_REMINDER"))
    const message = sender.sentMessages.find((msg) => msg.data.type === "DRAW_REMINDER")
    expect(message).toBeTruthy()
    expect(message).toMatchObject({
      tokens: ["user-one-token"],
      data: {
        type: "DRAW_REMINDER",
        pairSessionId,
        partnerDisplayName: "Two",
        reminderCount: "0",
      },
      android: {
        priority: "high",
        collapseKey: `draw-reminder-${pairSessionId}-${userOneId}`,
      },
    })

    const reminderRow = await localDb.query<{ reminder_count: number; due_at: string | Date }>(
      `
      SELECT reminder_count, due_at
      FROM draw_reminders
      WHERE pair_session_id = $1 AND user_id = $2
      LIMIT 1
      `,
      [pairSessionId, userOneId],
    )
    expect(reminderRow.rows[0]?.reminder_count).toBe(1)

    dispatch.dispose()
    await localDb.end()
  })

  it("reloads both people's widgets when a pairing is confirmed", async () => {
    const { inviter } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerWidgetToken(inviter.accessToken, "inviter-phone", "abcdef0123456789ab", "com.subhajit.mulberry.beta", "production")

    const confirmed = await app.inject({ method: "POST", url: "/debug/pairing-confirmation-push", headers: bearer(inviter.accessToken) })
    expect(confirmed.statusCode).toBe(200)
    await eventually(() => widgetSender.sent.length === 1)
    expect(widgetSender.sent[0]).toEqual({ token: "abcdef0123456789ab", bundleId: "com.subhajit.mulberry.beta", environment: "production" })
  })

  it("lets a device's widget fetch what to show with its secret", async () => {
    const { inviter } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    const secret = "ab".repeat(32)
    const register = await app.inject({
      method: "PUT",
      url: "/devices/widget-push",
      headers: bearer(inviter.accessToken),
      payload: { token: "inviter-phone", widgetPushToken: "abcdef0123456789ab", bundleId: "com.subhajit.mulberry.beta", apnsEnvironment: "production", widgetSecret: secret },
    })
    expect(register.statusCode).toBe(204)
    await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-02-14")

    const widget = () => app.inject({ method: "GET", url: "/widget/time-together", headers: { "x-mulberry-widget-secret": secret } })
    const paired = await widget()
    expect(paired.statusCode).toBe(200)
    expect(paired.json()).toEqual({ anniversaryDate: "2026-02-14", pairSessionId: inviter.pairSessionId })

    await app.inject({ method: "POST", url: "/pairing/disconnect", headers: bearer(inviter.accessToken) })
    expect((await widget()).json()).toEqual({ anniversaryDate: null, pairSessionId: null })

    const unknown = await app.inject({ method: "GET", url: "/widget/time-together", headers: { "x-mulberry-widget-secret": "cd".repeat(32) } })
    expect(unknown.statusCode).toBe(401)
    expect((await app.inject({ method: "GET", url: "/widget/time-together" })).statusCode).toBe(401)

    // Signed out, the device's token is revoked and its widget learns nothing more.
    await app.inject({ method: "DELETE", url: "/devices/fcm-token", headers: bearer(inviter.accessToken), payload: { token: "inviter-phone" } })
    expect((await widget()).statusCode).toBe(401)
  })

  it("tells both people's devices the pair ended and reloads their widgets", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerFcmToken(inviter.accessToken, "inviter-mac", "MACOS")
    await registerFcmToken(recipient.accessToken, "recipient-android")
    await registerWidgetToken(inviter.accessToken, "inviter-phone", "abcdef0123456789ab", "com.subhajit.mulberry.beta.dev", "sandbox")

    const disconnect = await app.inject({ method: "POST", url: "/pairing/disconnect", headers: bearer(inviter.accessToken) })
    expect(disconnect.statusCode).toBe(200)

    await eventually(() => pushSender.sentMessages.some((message) => message.data.type === "PAIR_ENDED"))
    const ended = pushSender.sentMessages.find((message) => message.data.type === "PAIR_ENDED")
    expect([...(ended?.tokens ?? [])].sort()).toEqual(["inviter-mac", "inviter-phone", "recipient-android"])
    expect(ended?.macTokens).toEqual(["inviter-mac"])
    expect(ended?.data).toEqual({ type: "PAIR_ENDED", pairSessionId: inviter.pairSessionId })
    await eventually(() => widgetSender.sent.length === 1)
    expect(widgetSender.sent[0]).toEqual({ token: "abcdef0123456789ab", bundleId: "com.subhajit.mulberry.beta.dev", environment: "sandbox" })
  })

  it("disconnects a paired session while clearing active partner metadata", async () => {
    const { inviter, recipient } = await pairUsers()

    const disconnect = await app.inject({
      method: "POST",
      url: "/pairing/disconnect",
      headers: bearer(inviter.accessToken),
    })

    expect(disconnect.statusCode).toBe(200)
    expect(disconnect.json().pairingStatus).toBe("UNPAIRED")
    expect(disconnect.json().onboardingCompleted).toBe(true)
    expect(disconnect.json().userDisplayName).toBe("Subhajit")
    expect(disconnect.json().partnerDisplayName).toBeNull()
    expect(disconnect.json().anniversaryDate).toBeNull()

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().pairingStatus).toBe("UNPAIRED")
    expect(recipientBootstrap.json().onboardingCompleted).toBe(true)
    expect(recipientBootstrap.json().userDisplayName).toBe("Ankita")
    expect(recipientBootstrap.json().partnerDisplayName).toBeNull()
    expect(recipientBootstrap.json().anniversaryDate).toBeNull()

    const secondDisconnect = await app.inject({
      method: "POST",
      url: "/pairing/disconnect",
      headers: bearer(inviter.accessToken),
    })
    expect(secondDisconnect.statusCode).toBe(400)
  })

  it("deletes an account, unpairs the partner and lets the same Google account start over", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "recipient-token")
    const draw = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "batch-before-delete",
        clientCreatedAt: new Date().toISOString(),
        operations: [clearCanvasOperation("client-op-before-delete")],
      },
    })
    expect(draw.statusCode).toBe(200)

    const deletion = await app.inject({
      method: "DELETE",
      url: "/me",
      headers: bearer(inviter.accessToken),
    })
    expect(deletion.statusCode).toBe(204)

    const staleBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(staleBootstrap.statusCode).toBe(401)
    const staleRefresh = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: inviter.refreshToken },
    })
    expect(staleRefresh.statusCode).toBe(401)

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().pairingStatus).toBe("UNPAIRED")
    expect(recipientBootstrap.json().userDisplayName).toBe("Ankita")
    expect(recipientBootstrap.json().partnerDisplayName).toBeNull()
    expect(recipientBootstrap.json().anniversaryDate).toBeNull()

    // An unpair also sends the pair's devices a silent PAIR_ENDED, in no fixed order.
    await eventually(() => pushSender.sentMessages.some((message) => message.data.type === "PAIRING_DISCONNECTED"))
    expect(pushSender.sentMessages.find((message) => message.data.type === "PAIRING_DISCONNECTED")).toMatchObject({
      tokens: ["recipient-token"],
      data: {
        type: "PAIRING_DISCONNECTED",
        pairSessionId: inviter.pairSessionId,
        actorUserId: inviter.userId,
        actorDisplayName: "Subhajit",
      },
    })

    const leftovers = await db.query<{ count: string | number }>(
      `
      SELECT
        (SELECT COUNT(*) FROM users WHERE id = $1)
        + (SELECT COUNT(*) FROM sessions WHERE user_id = $1)
        + (SELECT COUNT(*) FROM user_profiles WHERE user_id = $1)
        + (SELECT COUNT(*) FROM invites WHERE inviter_user_id = $1 OR recipient_user_id = $1)
        + (SELECT COUNT(*) FROM canvas_operations WHERE pair_session_id = $2)
        + (SELECT COUNT(*) FROM pair_sessions WHERE id = $2) AS count
      `,
      [inviter.userId, inviter.pairSessionId],
    )
    expect(Number(leftovers.rows[0].count)).toBe(0)

    const fresh = await signIn("subhajit@elaris.dev", "Subhajit")
    expect(fresh.userId).not.toBe(inviter.userId)
    const freshBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(fresh.accessToken),
    })
    expect(freshBootstrap.json().onboardingCompleted).toBe(false)
    expect(freshBootstrap.json().pairingStatus).toBe("UNPAIRED")
  })

  it("deletes an unpaired account without pushing anyone", async () => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(auth.accessToken, "Subhajit", "Ankita", "2026-01-01")
    await app.inject({ method: "POST", url: "/invites", headers: bearer(auth.accessToken) })

    const deletion = await app.inject({
      method: "DELETE",
      url: "/me",
      headers: bearer(auth.accessToken),
    })
    expect(deletion.statusCode).toBe(204)

    const users = await db.query(`SELECT id FROM users WHERE id = $1`, [auth.userId])
    expect(users.rows).toHaveLength(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(pushSender.sentMessages).toHaveLength(0)
  })

  it("refuses to delete an account without a valid session", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: "/me",
      headers: bearer("not-a-session"),
    })
    expect(response.statusCode).toBe(401)
  })

  it("removes the deleted user's photos but keeps the partner's own photo", async () => {
    const { inviter, recipient } = await pairUsers()
    const uploadPhoto = async (accessToken: string) => {
      const upload = createImageUploadPayload()
      const response = await app.inject({
        method: "PUT",
        url: "/me/profile-photo",
        headers: { ...bearer(accessToken), "content-type": upload.contentType },
        payload: upload.body,
      })
      expect(response.statusCode).toBe(200)
      return String(response.json().userPhotoUrl).replace("https://storage.example.test/", "")
    }
    const inviterPhoto = await uploadPhoto(inviter.accessToken)
    const recipientPhoto = await uploadPhoto(recipient.accessToken)
    wallpaperStorage.removedPaths.length = 0

    const deletion = await app.inject({
      method: "DELETE",
      url: "/me",
      headers: bearer(inviter.accessToken),
    })
    expect(deletion.statusCode).toBe(204)
    expect(wallpaperStorage.removedPaths).toEqual([inviterPhoto])

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.json().userPhotoUrl).toBe(`https://storage.example.test/${recipientPhoto}`)
  })

  it("closes the pair's canvas sync sockets when an account is deleted", async () => {
    const { inviter, recipient } = await pairUsers()
    const socket = await app.injectWS("/canvas/sync")
    socket.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: recipient.accessToken,
        pairSessionId: recipient.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    expect((await nextWsJson(socket)).type).toBe("READY")
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))

    const deletion = await app.inject({
      method: "DELETE",
      url: "/me",
      headers: bearer(inviter.accessToken),
    })
    expect(deletion.statusCode).toBe(204)
    await closed
  })

  it("requires fresh partner details before inviting after disconnect", async () => {
    const { inviter } = await pairUsers()

    const disconnect = await app.inject({
      method: "POST",
      url: "/pairing/disconnect",
      headers: bearer(inviter.accessToken),
    })
    expect(disconnect.statusCode).toBe(200)

    const blockedInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    expect(blockedInvite.statusCode).toBe(400)
    expect(blockedInvite.json().message).toBe("Partner details are required before creating an invite")

    const updatePartner = await updatePartnerProfile(inviter.accessToken, "Priya", "2026-02-14")
    expect(updatePartner.statusCode).toBe(200)
    expect(updatePartner.json().partnerDisplayName).toBe("Priya")
    expect(updatePartner.json().anniversaryDate).toBe("2026-02-14")

    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    expect(createInvite.statusCode).toBe(200)

    const recipient = await signIn("priya@elaris.dev", "Priya Google")
    const redeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: { code: createInvite.json().code },
    })
    expect(redeem.statusCode).toBe(200)
    expect(redeem.json().bootstrapState.userDisplayName).toBe("Priya")
    expect(redeem.json().bootstrapState.partnerDisplayName).toBe("Subhajit")
    expect(redeem.json().bootstrapState.anniversaryDate).toBe("2026-02-14")
  })

  it("allows unpaired users to update partner details without cooldown", async () => {
    const auth = await signIn("subhajit-unpaired-edit@elaris.dev", "Subhajit")
    await completeProfile(auth.accessToken, "Subhajit", "Ankita", "2026-01-01")

    const first = await updatePartnerProfile(auth.accessToken, "Ankita Nandi", "2026-01-02")
    expect(first.statusCode).toBe(200)
    expect(first.json().partnerProfileNextUpdateAt).toBeNull()

    const second = await updatePartnerProfile(auth.accessToken, "Priya", "2026-02-14")
    expect(second.statusCode).toBe(200)
    expect(second.json().partnerDisplayName).toBe("Priya")
    expect(second.json().anniversaryDate).toBe("2026-02-14")
    expect(second.json().partnerProfileNextUpdateAt).toBeNull()
  })

  it("enforces partner detail update cooldown only while paired", async () => {
    const { inviter, recipient } = await pairUsers()

    const first = await updatePartnerProfile(inviter.accessToken, "Ankita Nandi", "2026-01-02")
    expect(first.statusCode).toBe(200)
    expect(first.json().partnerDisplayName).toBe("Ankita Nandi")
    expect(first.json().partnerProfileNextUpdateAt).toBeTruthy()

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().userDisplayName).toBe("Ankita Nandi")
    expect(recipientBootstrap.json().anniversaryDate).toBe("2026-01-02")

    const blocked = await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-01-03")
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().message).toMatch(/^Partner details can be updated again at /)

    await db.query(
      `
      UPDATE user_profiles
      SET partner_profile_updated_at = NOW() - INTERVAL '73 hours'
      WHERE user_id = $1
      `,
      [inviter.userId],
    )

    const afterCooldown = await updatePartnerProfile(inviter.accessToken, "Ankita", "2026-01-03")
    expect(afterCooldown.statusCode).toBe(200)
    expect(afterCooldown.json().partnerDisplayName).toBe("Ankita")
    expect(afterCooldown.json().anniversaryDate).toBe("2026-01-03")
  })

  it("applies partner photo uploads through shared identity and cooldown", async () => {
    const { inviter, recipient } = await pairUsers()

    const firstUpload = createImageUploadPayload()
    const first = await app.inject({
      method: "PUT",
      url: "/me/partner-profile-photo",
      headers: {
        ...bearer(inviter.accessToken),
        "content-type": firstUpload.contentType,
      },
      payload: firstUpload.body,
    })
    expect(first.statusCode).toBe(200)
    expect(first.json().partnerPhotoUrl).toMatch(/^https:\/\/storage\.example\.test\/profile-photos\//)
    expect(first.json().partnerProfileNextUpdateAt).toBeTruthy()

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().userPhotoUrl).toBe(first.json().partnerPhotoUrl)

    const blockedUpload = createImageUploadPayload()
    const blocked = await app.inject({
      method: "PUT",
      url: "/me/partner-profile-photo",
      headers: {
        ...bearer(inviter.accessToken),
        "content-type": blockedUpload.contentType,
      },
      payload: blockedUpload.body,
    })
    expect(blocked.statusCode).toBe(409)
  })

  it("does not reuse an active invite when partner details have been cleared", async () => {
    const auth = await signIn("subhajit-active-invite@elaris.dev", "Subhajit")
    await completeProfile(auth.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(auth.accessToken),
    })
    expect(createInvite.statusCode).toBe(200)

    await db.query(
      `
      UPDATE user_profiles
      SET partner_display_name = NULL, anniversary_date = NULL
      WHERE user_id = $1
      `,
      [auth.userId],
    )

    const retry = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(auth.accessToken),
    })
    expect(retry.statusCode).toBe(400)
    expect(retry.json().message).toBe("Partner details are required before creating an invite")
  })

  it("hydrates invitee onboarding from inviter profile when code is redeemed during onboarding", async () => {
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()

    const recipient = await signIn("ankita@elaris.dev", "Ankita Google")
    const redeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: invite.code,
      },
    })

    expect(redeem.statusCode).toBe(200)
    const body = redeem.json()
    expect(body.bootstrapState.onboardingCompleted).toBe(true)
    expect(body.bootstrapState.pairingStatus).toBe("INVITE_PENDING_ACCEPTANCE")
    expect(body.bootstrapState.userDisplayName).toBe("Ankita")
    expect(body.bootstrapState.partnerDisplayName).toBe("Subhajit")
    expect(body.bootstrapState.anniversaryDate).toBe("2026-01-01")
    expect(body.bootstrapState.invite.inviterDisplayName).toBe("Subhajit")
    expect(body.bootstrapState.invite.recipientDisplayName).toBe("Ankita")

    const retry = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: invite.code,
      },
    })

    expect(retry.statusCode).toBe(200)
    expect(retry.json().bootstrapState.pairingStatus).toBe("INVITE_PENDING_ACCEPTANCE")
  })

  it("limits how many wrong invite codes an account can try", async () => {
    const inviter = await signIn("limit-inviter@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const invite = (await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })).json()
    const wrongCode = invite.code === "000000" ? "000001" : "000000"

    const guesser = await signIn("limit-guesser@elaris.dev", "Ankita")
    const redeem = (code: string) => app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(guesser.accessToken),
      payload: { code },
    })

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const miss = await redeem(wrongCode)
      expect(miss.statusCode).toBe(404)
      expect(miss.json().message).toBe("Invite code not found")
      expect(miss.json().code).toBe("INVITE_NOT_FOUND")
    }

    const blocked = await redeem(invite.code)
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json().message).toBe("Too many invite attempts. Try again later.")
    expect(blocked.json().code).toBe("TOO_MANY_INVITE_ATTEMPTS")

    await db.query(
      `UPDATE invite_redeem_failures SET window_started_at = NOW() - INTERVAL '2 hours'`,
    )
    const afterWindow = await redeem(invite.code)
    expect(afterWindow.statusCode).toBe(200)
  })

  it("updates an already-onboarded invitee profile from inviter partner details", async () => {
    const inviter = await signIn("subhajit-home-invite@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Old Partner", "2026-01-01")
    const updatePartner = await updatePartnerProfile(inviter.accessToken, "Priya", "2026-02-14")
    expect(updatePartner.statusCode).toBe(200)

    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    expect(createInvite.statusCode).toBe(200)
    const invite = createInvite.json()

    const recipient = await signIn("priya-home@elaris.dev", "Priya Google")
    await completeProfile(recipient.accessToken, "Existing Name", "Someone", "2026-01-01")
    const redeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: { code: invite.code },
    })

    expect(redeem.statusCode).toBe(200)
    expect(redeem.json().bootstrapState.userDisplayName).toBe("Priya")
    expect(redeem.json().bootstrapState.partnerDisplayName).toBe("Subhajit")
    expect(redeem.json().bootstrapState.anniversaryDate).toBe("2026-02-14")

    const accept = await app.inject({
      method: "POST",
      url: `/invites/${invite.inviteId}/accept`,
      headers: bearer(recipient.accessToken),
    })
    expect(accept.statusCode).toBe(200)
    expect(accept.json().bootstrapState.userDisplayName).toBe("Priya")
    expect(accept.json().bootstrapState.partnerDisplayName).toBe("Subhajit")
    expect(accept.json().bootstrapState.anniversaryDate).toBe("2026-02-14")
  })

  it("hydrates invitee profile photo from inviter partner photo metadata", async () => {
    const inviter = await signIn("subhajit-photo-invite@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Priya", "2026-02-14")
    const photo = createImageUploadPayload()
    const upload = await app.inject({
      method: "PUT",
      url: "/me/partner-profile-photo",
      headers: {
        ...bearer(inviter.accessToken),
        "content-type": photo.contentType,
      },
      payload: photo.body,
    })
    expect(upload.statusCode).toBe(200)

    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    expect(createInvite.statusCode).toBe(200)

    const recipient = await signIn("priya-photo-invite@elaris.dev", "Priya Google")
    await completeProfile(recipient.accessToken, "Existing Name", "Someone", "2026-01-01")
    const redeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: { code: createInvite.json().code },
    })

    expect(redeem.statusCode).toBe(200)
    expect(redeem.json().bootstrapState.userPhotoUrl).toBe(upload.json().partnerPhotoUrl)
  })

  it("declining an invite clears invite-derived onboarding and returns to onboarding", async () => {
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()
    const recipient = await signIn("ankita@elaris.dev", "Ankita Google")
    await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: invite.code,
      },
    })

    const decline = await app.inject({
      method: "POST",
      url: `/invites/${invite.inviteId}/decline`,
      headers: bearer(recipient.accessToken),
    })

    expect(decline.statusCode).toBe(200)
    const body = decline.json()
    expect(body.onboardingCompleted).toBe(false)
    expect(body.pairingStatus).toBe("UNPAIRED")
    expect(body.userDisplayName).toBeNull()
    expect(body.partnerDisplayName).toBeNull()
    expect(body.anniversaryDate).toBeNull()
  })

  it("rejects expired and already consumed invite codes deterministically", async () => {
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()

    await db.query(
      `UPDATE invites SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1`,
      [invite.inviteId],
    )

    const recipient = await signIn("ankita@elaris.dev", "Ankita")
    const expiredRedeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: invite.code,
      },
    })

    expect(expiredRedeem.statusCode).toBe(400)

    const secondInviteResponse = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const secondInvite = secondInviteResponse.json()

    await completeProfile(recipient.accessToken, "Ankita", "Subhajit", "2026-01-01")
    await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: {
        code: secondInvite.code,
      },
    })
    await app.inject({
      method: "POST",
      url: `/invites/${secondInvite.inviteId}/accept`,
      headers: bearer(recipient.accessToken),
    })

    const thirdUser = await signIn("third@elaris.dev", "Third")
    const consumedRedeem = await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(thirdUser.accessToken),
      payload: {
        code: secondInvite.code,
      },
    })

    expect(consumedRedeem.statusCode).toBe(400)
  })

  it("persists canvas operations with monotonic revisions and deduplicates client retries", async () => {
    const { inviter } = await pairUsers()
    const operation = {
      clientOperationId: "client-op-1",
      type: "ADD_STROKE",
      strokeId: "stroke-1",
      payload: {
        id: "stroke-1",
        colorArgb: 4278190080,
        width: 8,
        createdAt: 123,
        firstPoint: { x: 10, y: 20 },
      },
      clientCreatedAt: new Date().toISOString(),
    }

    const first = await app.injectWS("/canvas/sync")
    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(JSON.stringify({ type: "CLIENT_OP", operation }))
    const ack = await nextWsJson(first)
    expect(ack.type).toBe("ACK")
    expect(ack.serverRevision).toBe(1)

    first.send(JSON.stringify({ type: "CLIENT_OP", operation }))
    const duplicateAck = await nextWsJson(first)
    expect(duplicateAck.serverRevision).toBe(1)

    const ops = await app.inject({
      method: "GET",
      url: "/canvas/ops?afterRevision=0",
      headers: bearer(inviter.accessToken),
    })
    expect(ops.statusCode).toBe(200)
    expect(ops.json().operations).toHaveLength(1)
    first.close()
  })

  it("broadcasts accepted canvas operations to the paired peer", async () => {
    const { inviter, recipient } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")
    const second = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    second.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: recipient.accessToken,
        pairSessionId: recipient.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    await nextWsJson(second)

    const peerMessage = nextWsJson(second)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP",
        operation: {
          clientOperationId: "client-op-broadcast",
          type: "CLEAR_CANVAS",
          strokeId: null,
          payload: {},
          clientCreatedAt: new Date().toISOString(),
        },
      }),
    )

    const ack = await nextWsJson(first)
    const serverOp = await peerMessage
    expect(ack.type).toBe("ACK")
    expect(serverOp.type).toBe("SERVER_OP")
    expect(serverOp.operation.serverRevision).toBe(1)
    await expectNoWsJson(first)
    first.close()
    second.close()
  })

  it("broadcasts accepted canvas batches only to the paired peer", async () => {
    const { inviter, recipient } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")
    const second = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    second.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: recipient.accessToken,
        pairSessionId: recipient.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    await nextWsJson(second)

    const senderMessages = nextNWsJson(first, 2)
    const peerMessage = nextWsJson(second)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "peer-only-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("peer-only-op-1", "peer-only-stroke", 1, 1),
          finishStrokeOperation("peer-only-op-2", "peer-only-stroke"),
        ],
      }),
    )

    const [messages, serverBatch] = await Promise.all([senderMessages, peerMessage])
    expect(messages.map((message) => message.type)).toEqual(["ACK_BATCH", "FLOW_CONTROL"])
    expect(serverBatch.type).toBe("SERVER_OP_BATCH")
    expect(serverBatch.operations.map((operation: { serverRevision: number }) => operation.serverRevision))
      .toEqual([1, 2])
    await expectNoWsJson(first)
    first.close()
    second.close()
  })

  it("accepts canvas operation batches with contiguous revisions", async () => {
    const { inviter } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          {
            clientOperationId: "batch-op-1",
            type: "ADD_STROKE",
            strokeId: "batch-stroke-1",
            payload: {
              id: "batch-stroke-1",
              colorArgb: 4278190080,
              width: 8,
              createdAt: 123,
              firstPoint: { x: 1, y: 2 },
            },
            clientCreatedAt: new Date().toISOString(),
          },
          {
            clientOperationId: "batch-op-2",
            type: "FINISH_STROKE",
            strokeId: "batch-stroke-1",
            payload: {},
            clientCreatedAt: new Date().toISOString(),
          },
        ],
      }),
    )

    const ack = await nextWsJson(first)
    expect(ack.type).toBe("ACK_BATCH")
    expect(ack.ackedClientOperationIds).toEqual(["batch-op-1", "batch-op-2"])
    expect(ack.ackedThroughRevision).toBe(2)
    expect(ack.operations.map((operation: { serverRevision: number }) => operation.serverRevision))
      .toEqual([1, 2])
    first.close()
  })

  it("keeps canvas snapshot materialized to the latest current state", async () => {
    const { inviter } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "snapshot-batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("snapshot-op-1", "deleted-stroke", 1, 1),
          appendPointsOperation("snapshot-op-2", "deleted-stroke", [{ x: 2, y: 2 }]),
          finishStrokeOperation("snapshot-op-3", "deleted-stroke"),
          deleteStrokeOperation("snapshot-op-4", "deleted-stroke"),
          clearCanvasOperation("snapshot-op-5"),
          addStrokeOperation("snapshot-op-6", "current-stroke", 9, 9),
          finishStrokeOperation("snapshot-op-7", "current-stroke"),
        ],
      }),
    )

    const ack = await nextWsJson(first)
    expect(ack.type).toBe("ACK_BATCH")
    expect(ack.ackedThroughRevision).toBe(7)

    const snapshot = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })
    const tail = await app.inject({
      method: "GET",
      url: "/canvas/ops?afterRevision=5",
      headers: bearer(inviter.accessToken),
    })

    expect(snapshot.statusCode).toBe(200)
    expect(snapshot.json().revision).toBe(7)
    expect(snapshot.json().snapshotRevision).toBe(7)
    expect(snapshot.json().latestRevision).toBe(7)
    expect(snapshot.json().snapshot.strokes.map((stroke: { id: string }) => stroke.id))
      .toEqual(["current-stroke"])
    expect(snapshot.json().snapshot.textElements ?? []).toEqual([])
    expect(snapshot.json().snapshot.elements ?? []).toEqual([])
    expect(tail.json().operations.map((operation: { serverRevision: number }) => operation.serverRevision))
      .toEqual([6, 7])
    first.close()
  })

  it("defers snapshot materialization for in-progress strokes until finish", async () => {
    const { inviter } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "in-progress-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("in-progress-op-1", "in-progress-stroke", 1, 1),
          appendPointsOperation("in-progress-op-2", "in-progress-stroke", [{ x: 2, y: 2 }]),
        ],
      }),
    )

    const inProgressAck = await nextWsJson(first)
    expect(inProgressAck.type).toBe("ACK_BATCH")
    expect(inProgressAck.ackedThroughRevision).toBe(2)

    const inProgressSnapshot = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })

    expect(inProgressSnapshot.statusCode).toBe(200)
    expect(inProgressSnapshot.json().snapshotRevision).toBe(0)
    expect(inProgressSnapshot.json().latestRevision).toBe(2)
    expect(inProgressSnapshot.json().snapshot.strokes).toEqual([])
    expect(inProgressSnapshot.json().snapshot.textElements ?? []).toEqual([])
    expect(inProgressSnapshot.json().snapshot.elements ?? []).toEqual([])

    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "finish-in-progress-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [finishStrokeOperation("in-progress-op-3", "in-progress-stroke")],
      }),
    )
    await nextWsJson(first)

    const finishedSnapshot = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })
    const stroke = finishedSnapshot.json().snapshot.strokes[0]
    expect(finishedSnapshot.json().snapshotRevision).toBe(3)
    expect(finishedSnapshot.json().latestRevision).toBe(3)
    expect(stroke.points).toEqual([{ x: 1, y: 1 }, { x: 2, y: 2 }])
    expect(finishedSnapshot.json().snapshot.textElements ?? []).toEqual([])
    expect(finishedSnapshot.json().snapshot.elements ?? []).toEqual([])
    first.close()
  })

  it("materializes text elements into canvas snapshots", async () => {
    const { inviter } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)

    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "text-batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addTextElementOperation("text-op-1", "text-1", "Hello", 0.5, 0.5),
          updateTextElementOperation("text-op-2", "text-1", "Hello world", 0.5, 0.5),
        ],
      }),
    )

    const ack = await nextWsJson(first)
    expect(ack.type).toBe("ACK_BATCH")
    expect(ack.ackedThroughRevision).toBe(2)

    const snapshotAfterUpsert = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })
    expect(snapshotAfterUpsert.statusCode).toBe(200)
    expect(snapshotAfterUpsert.json().snapshot.textElements.map((element: { id: string }) => element.id))
      .toEqual(["text-1"])
    expect(snapshotAfterUpsert.json().snapshot.textElements[0].text).toBe("Hello world")
    expect(snapshotAfterUpsert.json().snapshot.elements.map((element: { kind: string; id: string }) => [element.kind, element.id]))
      .toEqual([["TEXT", "text-1"]])

    first.send(
      JSON.stringify({
        type: "CLIENT_OP",
        operation: deleteTextElementOperation("text-op-3", "text-1"),
      }),
    )
    const deleteAck = await nextWsJson(first)
    expect(deleteAck.type).toBe("ACK")
    expect(deleteAck.serverRevision).toBe(3)

    const snapshotAfterDelete = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })
    expect(snapshotAfterDelete.statusCode).toBe(200)
    expect(snapshotAfterDelete.json().snapshot.textElements).toEqual([])
    expect(snapshotAfterDelete.json().snapshot.elements).toEqual([])
    first.close()
  })

  it("materializes sticker elements into canvas snapshots and preserves overlay ordering", async () => {
    const { inviter } = await pairUsers()
    const first = await app.injectWS("/canvas/sync")

    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)

    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "sticker-batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addTextElementOperation("sticker-op-1", "text-1", "Hello", 0.5, 0.5),
          addStickerElementOperation("sticker-op-2", "sticker-1", "kawaii-cats", 1, "8", 0.6, 0.6),
          updateTextElementOperation("sticker-op-3", "text-1", "Hello world", 0.5, 0.5),
        ],
      }),
    )
    const ack = await nextWsJson(first)
    expect(ack.type).toBe("ACK_BATCH")
    expect(ack.ackedThroughRevision).toBe(3)

    const snapshotAfterUpsert = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })

    expect(snapshotAfterUpsert.statusCode).toBe(200)
    expect(snapshotAfterUpsert.json().snapshot.textElements.map((element: { id: string }) => element.id))
      .toEqual(["text-1"])
    expect(snapshotAfterUpsert.json().snapshot.elements.map((element: { kind: string; id: string }) => [element.kind, element.id]))
      .toEqual([["STICKER", "sticker-1"], ["TEXT", "text-1"]])

    first.send(
      JSON.stringify({
        type: "CLIENT_OP",
        operation: deleteStickerElementOperation("sticker-op-4", "sticker-1"),
      }),
    )
    const deleteAck = await nextWsJson(first)
    expect(deleteAck.type).toBe("ACK")
    expect(deleteAck.serverRevision).toBe(4)

    const snapshotAfterDelete = await app.inject({
      method: "GET",
      url: "/canvas/snapshot",
      headers: bearer(inviter.accessToken),
    })
    expect(snapshotAfterDelete.statusCode).toBe(200)
    expect(snapshotAfterDelete.json().snapshot.elements.map((element: { kind: string; id: string }) => [element.kind, element.id]))
      .toEqual([["TEXT", "text-1"]])
    first.close()
  })

  it.each(["ANDROID", "IOS", "MACOS"])("registers and revokes %s FCM device tokens", async (platform) => {
    const auth = await signIn("subhajit@elaris.dev", "Subhajit")

    const first = await app.inject({
      method: "POST",
      url: "/devices/fcm-token",
      headers: bearer(auth.accessToken),
      payload: {
        token: "fcm-token-1",
        platform,
        appEnvironment: "dev",
      },
    })
    const second = await app.inject({
      method: "POST",
      url: "/devices/fcm-token",
      headers: bearer(auth.accessToken),
      payload: {
        token: "fcm-token-1",
        platform,
        appEnvironment: "dev",
      },
    })

    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json().userId).toBe(auth.userId)
    expect(second.json().revokedAt).toBeNull()

    const deleted = await app.inject({
      method: "DELETE",
      url: "/devices/fcm-token",
      headers: bearer(auth.accessToken),
      payload: {
        token: "fcm-token-1",
      },
    })
    expect(deleted.statusCode).toBe(204)

    const tokenRows = await db.query<{ revoked_at: Date | string | null }>(
      `SELECT revoked_at FROM device_tokens WHERE token = $1`,
      ["fcm-token-1"],
    )
    expect(tokenRows.rows[0].revoked_at).toBeTruthy()
  })

  it("issues a Canny SSO token for the signed-in user", async () => {
    const auth = await signIn("feedback@elaris.dev", "Feedback Google", "https://example.com/avatar.png")
    await completeProfile(auth.accessToken, "Feedback User", "Partner", "2026-01-01")

    const response = await app.inject({
      method: "GET",
      url: "/feedback/canny-sso-token",
      headers: bearer(auth.accessToken),
    })

    expect(response.statusCode).toBe(200)
    const token = response.json().token as string
    const [encodedHeader, encodedPayload, signature] = token.split(".")
    expect(signature).toBe(
      createHmac("sha256", "test-canny-secret")
        .update(`${encodedHeader}.${encodedPayload}`)
        .digest("base64url"),
    )
    expect(JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"))).toMatchObject({
      alg: "HS256",
      typ: "JWT",
    })
    expect(JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"))).toMatchObject({
      avatarURL: "https://example.com/avatar.png",
      email: "feedback@elaris.dev",
      id: auth.userId,
      name: "Feedback User",
    })
  })

  it("dispatches canvas update pushes to only the paired peer for durable milestones", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(inviter.accessToken, "actor-token")
    await registerFcmToken(recipient.accessToken, "peer-token")

    const first = await app.injectWS("/canvas/sync")
    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "push-batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("push-op-1", "push-stroke", 1, 1),
          appendPointsOperation("push-op-2", "push-stroke", [{ x: 2, y: 2 }]),
          finishStrokeOperation("push-op-3", "push-stroke"),
        ],
      }),
    )
    await nextWsJson(first)
    await eventually(() => pushSender.sentMessages.length === 1)

    const message = pushSender.sentMessages[0]
    expect(message.tokens).toEqual(["peer-token"])
    expect(message.data).toMatchObject({
      type: "CANVAS_UPDATED",
      pairSessionId: inviter.pairSessionId,
      latestRevision: "3",
      snapshotRevision: "3",
      actorUserId: inviter.userId,
    })
    expect(message.android.priority).toBe("high")
    expect(message.android.collapseKey).toBe(`canvas-${inviter.pairSessionId}`)
    expect(message.android.ttlMs).toBe(24 * 60 * 60 * 1_000)
    first.close()
  })

  it("debounces canvas update pushes and sends the latest revision", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "debounced-peer-token")
    const first = await app.injectWS("/canvas/sync")
    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP_BATCH",
        batchId: "debounce-batch-1",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          clearCanvasOperation("debounce-op-1"),
          clearCanvasOperation("debounce-op-2"),
          clearCanvasOperation("debounce-op-3"),
        ],
      }),
    )
    await nextWsJson(first)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0].data).toMatchObject({
      type: "CANVAS_UPDATED",
      latestRevision: "3",
    })
    first.close()
  })

  it("tells the drawer's other Apple devices of a canvas change, but not the device that drew", async () => {
    const { inviter, recipient } = await pairUsers()
    const inviterMac = await signIn("subhajit@elaris.dev", "Subhajit")
    const inviterAndroid = await signIn("subhajit@elaris.dev", "Subhajit")
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerFcmToken(inviterMac.accessToken, "inviter-mac", "MACOS")
    await registerFcmToken(inviterAndroid.accessToken, "inviter-android", "ANDROID")
    await registerFcmToken(recipient.accessToken, "peer-phone", "IOS")

    // A refreshed session is still the same Mac.
    const refreshed = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: inviterMac.refreshToken },
    })
    expect(refreshed.statusCode).toBe(200)
    const drawStroke = (accessToken: string, id: string) =>
      app.inject({
        method: "POST",
        url: "/canvas/ops/batch",
        headers: bearer(accessToken),
        payload: {
          batchId: `${id}-batch`,
          clientCreatedAt: new Date().toISOString(),
          operations: [
            addStrokeOperation(`${id}-1`, id, 1, 1),
            appendPointsOperation(`${id}-2`, id, [{ x: 2, y: 2 }]),
            finishStrokeOperation(`${id}-3`, id),
          ],
        },
      })

    expect((await drawStroke(refreshed.json().accessToken, "mac-stroke")).statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 1)
    expect(pushSender.sentMessages[0].tokens.sort()).toEqual(["inviter-phone", "peer-phone"])
    expect(pushSender.sentMessages[0].macTokens).toEqual([])
    expect(pushSender.sentMessages[0].data).toMatchObject({ type: "CANVAS_UPDATED", actorUserId: inviter.userId })

    // A token registered before sign-ins were kept may be the drawer's own device; it is left out.
    await db.query(`UPDATE device_tokens SET sign_in_id = NULL WHERE token = 'inviter-mac'`)
    expect((await drawStroke(inviter.accessToken, "phone-stroke")).statusCode).toBe(200)
    await eventually(() => pushSender.sentMessages.length === 2)
    expect(pushSender.sentMessages[1].tokens).toEqual(["peer-phone"])
  })

  it("leaves out every device that drew while a canvas push waited", async () => {
    const { inviter, recipient } = await pairUsers()
    const inviterMac = await signIn("subhajit@elaris.dev", "Subhajit")
    await registerFcmToken(inviter.accessToken, "inviter-phone", "IOS")
    await registerFcmToken(inviterMac.accessToken, "inviter-mac", "MACOS")
    await registerFcmToken(recipient.accessToken, "peer-phone", "IOS")
    const dispatch = new PushDispatchService(db, pushSender, { debounceMs: 60_000 })

    dispatch.enqueueCanvasUpdated(inviter.pairSessionId, await editor(inviter.accessToken), 1)
    dispatch.enqueueCanvasUpdated(inviter.pairSessionId, await editor(recipient.accessToken), 2)
    await dispatch.flushPairSession(inviter.pairSessionId)

    expect(pushSender.sentMessages).toHaveLength(1)
    expect(pushSender.sentMessages[0].tokens).toEqual(["inviter-mac"])
    expect(pushSender.sentMessages[0].data).toMatchObject({ latestRevision: "2", actorUserId: recipient.userId })
    dispatch.dispose()
  })

  it("sends the canvas nudge to Android and Macs but not iPhones", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "peer-android", "ANDROID")
    await registerFcmToken(recipient.accessToken, "peer-phone", "IOS")
    await registerFcmToken(recipient.accessToken, "peer-mac", "MACOS")
    const dispatch = new PushDispatchService(db, pushSender, {
      canvasNudgeDelayMs: 0,
      canvasNudgePollIntervalMs: 10,
      drawReminderPollIntervalMs: 1_000_000,
    })

    dispatch.enqueueCanvasNudge(inviter.pairSessionId, inviter.userId, 3)
    await eventually(() => pushSender.sentMessages.some((message) => message.data.type === "CANVAS_NUDGE"))
    dispatch.dispose()

    const nudge = pushSender.sentMessages.find((message) => message.data.type === "CANVAS_NUDGE")
    expect(nudge?.tokens.sort()).toEqual(["peer-android", "peer-mac"])
    expect(nudge?.macTokens).toEqual(["peer-mac"])
  })

  it("tracks pair streak days from finished strokes", async () => {
    const { inviter } = await pairUsers()
    const today = offsetDate(0)
    const yesterday = offsetDate(-1)

    const response = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "streak-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          { ...finishStrokeOperation("streak-yesterday", "stroke-a"), clientLocalDate: yesterday },
          { ...finishStrokeOperation("streak-today-1", "stroke-b"), clientLocalDate: today },
          { ...finishStrokeOperation("streak-today-2", "stroke-c"), clientLocalDate: today },
        ],
      },
    })
    expect(response.statusCode).toBe(200)

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().currentStreakDays).toBe(2)
  })

  it("records an account's first drawing once, across pairs, for the apps to celebrate", async () => {
    const { inviter, recipient: invitee } = await pairUsers()
    const hasDrawn = async (accessToken: string) =>
      (await app.inject({ method: "GET", url: "/bootstrap", headers: bearer(accessToken) })).json().hasDrawn

    expect(await hasDrawn(inviter.accessToken)).toBe(false)
    expect(await hasDrawn(invitee.accessToken)).toBe(false)

    const draw = (operations: unknown[]) =>
      app.inject({
        method: "POST",
        url: "/canvas/ops/batch",
        headers: bearer(inviter.accessToken),
        payload: { batchId: `first-draw-${operations.length}`, clientCreatedAt: new Date().toISOString(), operations },
      })

    // A stroke still being drawn is not a drawing yet.
    expect((await draw([addStrokeOperation("first-add", "first-stroke", 10, 10)])).statusCode).toBe(200)
    expect(await hasDrawn(inviter.accessToken)).toBe(false)

    expect((await draw([
      addStrokeOperation("first-add", "first-stroke", 10, 10),
      finishStrokeOperation("first-finish", "first-stroke"),
    ])).statusCode).toBe(200)
    expect(await hasDrawn(inviter.accessToken)).toBe(true)
    expect(await hasDrawn(invitee.accessToken)).toBe(false)

    const first = await db.query<{ first_drew_at: Date }>(`SELECT first_drew_at FROM users WHERE id = $1`, [inviter.userId])
    await draw([finishStrokeOperation("second-finish", "first-stroke")])
    const later = await db.query<{ first_drew_at: Date }>(`SELECT first_drew_at FROM users WHERE id = $1`, [inviter.userId])
    expect(later.rows[0].first_drew_at).toEqual(first.rows[0].first_drew_at)
  })

  it("backfills earlier drawings into the first-drawing record only once", async () => {
    const { inviter, recipient: invitee } = await pairUsers()
    await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "backfill-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          addStrokeOperation("backfill-add", "backfill-stroke", 10, 10),
          finishStrokeOperation("backfill-finish", "backfill-stroke"),
        ],
      },
    })

    // As if the drawing happened before the server recorded first drawings.
    await db.query(`UPDATE users SET first_drew_at = NULL`)
    await db.query(`DELETE FROM schema_backfills`)
    await runBackfills(db)
    const drew = await db.query<{ id: string; first_drew_at: Date | null }>(`SELECT id, first_drew_at FROM users`)
    expect(drew.rows.find((row) => row.id === inviter.userId)?.first_drew_at).not.toBeNull()
    expect(drew.rows.find((row) => row.id === invitee.userId)?.first_drew_at).toBeNull()

    // Already run: a later start leaves the record alone.
    await db.query(`UPDATE users SET first_drew_at = NULL`)
    await runBackfills(db)
    const after = await db.query<{ first_drew_at: Date | null }>(`SELECT first_drew_at FROM users WHERE id = $1`, [inviter.userId])
    expect(after.rows[0].first_drew_at).toBeNull()
  })

  it("can clear today's streak activity day via debug route", async () => {
    const { inviter, recipient } = await pairUsers()
    const today = offsetDate(0)
    const yesterday = offsetDate(-1)

    const response = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "streak-clear-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          { ...finishStrokeOperation("streak-clear-yesterday", "stroke-a"), clientLocalDate: yesterday },
          { ...finishStrokeOperation("streak-clear-today", "stroke-b"), clientLocalDate: today },
        ],
      },
    })
    expect(response.statusCode).toBe(200)

    const cleared = await app.inject({
      method: "POST",
      url: "/debug/streak/clear-activity-day",
      headers: bearer(inviter.accessToken),
      payload: { day: today },
    })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json()).toEqual({ ok: true })

    const inviterBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(inviterBootstrap.statusCode).toBe(200)
    expect(inviterBootstrap.json().currentStreakDays).toBe(1)

    const recipientBootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(recipient.accessToken),
    })
    expect(recipientBootstrap.statusCode).toBe(200)
    expect(recipientBootstrap.json().currentStreakDays).toBe(1)
  })

  it("tracks pair streak days from text and sticker edits", async () => {
    const { inviter } = await pairUsers()
    const today = offsetDate(0)
    const yesterday = offsetDate(-1)

    const response = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "streak-text-sticker-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          { ...addTextElementOperation("streak-text-yesterday", "text-1", "Hello", 0.5, 0.5), clientLocalDate: yesterday },
          { ...addStickerElementOperation("streak-sticker-today", "sticker-1", "test-pack", 1, "sticker-a", 0.5, 0.5), clientLocalDate: today },
          { ...updateTextElementOperation("streak-text-update-today", "text-1", "Hello again", 0.6, 0.6), clientLocalDate: today },
        ],
      },
    })
    expect(response.statusCode).toBe(200)

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().currentStreakDays).toBe(2)
  })

  it("resets current streak when the latest activity day is stale", async () => {
    const { inviter } = await pairUsers()
    const staleDay = offsetDate(-3)

    const response = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "stale-streak-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          { ...finishStrokeOperation("stale-streak", "stroke-old"), clientLocalDate: staleDay },
        ],
      },
    })
    expect(response.statusCode).toBe(200)

    const bootstrap = await app.inject({
      method: "GET",
      url: "/bootstrap",
      headers: bearer(inviter.accessToken),
    })
    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json().currentStreakDays).toBe(0)
  })

  it("remembers per account, across devices, that a lost streak's bolt was seen", async () => {
    const { inviter, recipient } = await pairUsers()
    const today = offsetDate(0)
    const lastDay = offsetDate(-2)
    const draw = await app.inject({
      method: "POST",
      url: "/canvas/ops/batch",
      headers: bearer(inviter.accessToken),
      payload: {
        batchId: "lost-seen-batch",
        clientCreatedAt: new Date().toISOString(),
        operations: [
          { ...finishStrokeOperation("lost-seen-3", "stroke-a"), clientLocalDate: offsetDate(-3) },
          { ...finishStrokeOperation("lost-seen-2", "stroke-b"), clientLocalDate: lastDay },
        ],
      },
    })
    expect(draw.statusCode).toBe(200)
    const streak = async (accessToken: string) =>
      (await app.inject({ method: "GET", url: `/streak?today=${today}`, headers: bearer(accessToken) })).json()

    const before = await streak(inviter.accessToken)
    expect(before.currentStreakDays).toBe(0)
    expect(before.previousStreakDays).toBe(2)
    expect(before.lastActivityDay).toBe(lastDay)
    expect(before.lostStreakSeen).toBe(false)

    const missingDay = await app.inject({
      method: "POST",
      url: "/streak/lost-seen",
      headers: bearer(inviter.accessToken),
      payload: {},
    })
    expect(missingDay.statusCode).toBe(400)

    const seen = await app.inject({
      method: "POST",
      url: "/streak/lost-seen",
      headers: bearer(inviter.accessToken),
      payload: { day: lastDay },
    })
    expect(seen.statusCode).toBe(200)
    expect((await streak(inviter.accessToken)).lostStreakSeen).toBe(true)
    // The partner watches it for themselves.
    expect((await streak(recipient.accessToken)).lostStreakSeen).toBe(false)

    // A later streak that ends again is a new loss.
    await db.query(`UPDATE users SET streak_loss_seen_day = $2::date WHERE id = $1`, [inviter.userId, offsetDate(-10)])
    expect((await streak(inviter.accessToken)).lostStreakSeen).toBe(false)

    const reset = await app.inject({
      method: "POST",
      url: "/debug/streak/reset-lost-seen",
      headers: bearer(inviter.accessToken),
    })
    expect(reset.statusCode).toBe(200)
    expect((await streak(inviter.accessToken)).lostStreakSeen).toBe(false)
  })

  it("marks permanently invalid push tokens revoked", async () => {
    const { inviter, recipient } = await pairUsers()
    await registerFcmToken(recipient.accessToken, "invalid-peer-token")
    pushSender.invalidTokens.add("invalid-peer-token")
    const first = await app.injectWS("/canvas/sync")
    first.send(
      JSON.stringify({
        type: "HELLO",
        accessToken: inviter.accessToken,
        pairSessionId: inviter.pairSessionId,
        lastAppliedServerRevision: 0,
      }),
    )
    await nextWsJson(first)
    first.send(
      JSON.stringify({
        type: "CLIENT_OP",
        operation: clearCanvasOperation("invalid-token-op"),
      }),
    )
    await nextWsJson(first)
    await eventually(async () => {
      const rows = await db.query<{ revoked_at: Date | string | null }>(
        `SELECT revoked_at FROM device_tokens WHERE token = $1`,
        ["invalid-peer-token"],
      )
      return Boolean(rows.rows[0]?.revoked_at)
    })
    first.close()
  })

  async function signIn(email: string, name: string, photoUrl?: string) {
    const response = await app.inject({
      method: "POST",
      url: "/auth/google",
      payload: {
        idToken: `dev-google:${email}:${name}${photoUrl ? `:${photoUrl}` : ""}`,
      },
    })
    expect(response.statusCode).toBe(200)
    return response.json() as {
      accessToken: string
      refreshToken: string
      userId: string
    }
  }

  async function completeProfile(
    accessToken: string,
    displayName: string,
    partnerDisplayName: string,
    anniversaryDate: string,
  ) {
    const response = await app.inject({
      method: "PUT",
      url: "/me/profile",
      headers: bearer(accessToken),
      payload: {
        displayName,
        partnerDisplayName,
        anniversaryDate,
      },
    })
    expect(response.statusCode).toBe(200)
  }

  async function updatePartnerProfile(
    accessToken: string,
    partnerDisplayName: string,
    anniversaryDate: string,
  ) {
    return app.inject({
      method: "PUT",
      url: "/me/partner-profile",
      headers: bearer(accessToken),
      payload: {
        partnerDisplayName,
        anniversaryDate,
      },
    })
  }

  /** Runs `work`, counting its database round trips: each query, plus BEGIN and COMMIT per transaction. */
  async function countRoundTrips<T>(work: () => Promise<T>): Promise<{ result: T; roundTrips: number }> {
    const original = { query: db.query, transaction: db.transaction }
    let roundTrips = 0
    const counted = (query: Database["query"]): Database["query"] =>
      ((...args: Parameters<Database["query"]>) => {
        roundTrips += 1
        return query(...args)
      }) as Database["query"]
    db.query = counted(original.query)
    db.transaction = (fn) => {
      roundTrips += 2
      return original.transaction((tx) => fn({ query: counted(tx.query) }))
    }
    try {
      return { result: await work(), roundTrips }
    } finally {
      db.query = original.query
      db.transaction = original.transaction
    }
  }

  async function pairUsers() {
    const inviter = await signIn("subhajit@elaris.dev", "Subhajit")
    await completeProfile(inviter.accessToken, "Subhajit", "Ankita", "2026-01-01")
    const createInvite = await app.inject({
      method: "POST",
      url: "/invites",
      headers: bearer(inviter.accessToken),
    })
    const invite = createInvite.json()

    const recipient = await signIn("ankita@elaris.dev", "Ankita")
    await completeProfile(recipient.accessToken, "Ankita", "Subhajit", "2026-01-01")
    await app.inject({
      method: "POST",
      url: "/invites/redeem",
      headers: bearer(recipient.accessToken),
      payload: { code: invite.code },
    })
    const accept = await app.inject({
      method: "POST",
      url: `/invites/${invite.inviteId}/accept`,
      headers: bearer(recipient.accessToken),
    })
    expect(accept.statusCode).toBe(200)
    const pairSessionId = accept.json().pairSessionId as string
    return {
      inviter: { ...inviter, pairSessionId },
      recipient: { ...recipient, pairSessionId },
    }
  }

  async function editor(accessToken: string): Promise<CanvasEditor> {
    const rows = await db.query<Pick<SessionRecord, "user_id" | "sign_in_id">>(
      `SELECT user_id, sign_in_id FROM sessions WHERE access_token = $1`,
      [accessToken],
    )
    return { userId: rows.rows[0].user_id, signInId: rows.rows[0].sign_in_id }
  }

  function registerWidgetToken(
    accessToken: string,
    token: string,
    widgetPushToken: string,
    bundleId: string,
    apnsEnvironment: WidgetPushTarget["environment"],
  ) {
    return app.inject({
      method: "PUT",
      url: "/devices/widget-push",
      headers: bearer(accessToken),
      payload: { token, widgetPushToken, bundleId, apnsEnvironment },
    })
  }

  async function registerFcmToken(accessToken: string, token: string, platform: DevicePlatform = "ANDROID") {
    const response = await app.inject({
      method: "POST",
      url: "/devices/fcm-token",
      headers: bearer(accessToken),
      payload: {
        token,
        platform,
        appEnvironment: "dev",
      },
    })
    expect(response.statusCode).toBe(200)
  }
})

function bearer(accessToken: string) {
  return {
    authorization: `Bearer ${accessToken}`,
  }
}

function nextWsJson(socket: { once: (event: string, listener: (raw: unknown) => void) => void }) {
  return new Promise<Record<string, any>>((resolve) => {
    socket.once("message", (raw) => {
      resolve(JSON.parse(String(raw)))
    })
  })
}

function nextNWsJson(
  socket: {
    on: (event: string, listener: (raw: unknown) => void) => void
    removeListener: (event: string, listener: (raw: unknown) => void) => void
  },
  count: number,
) {
  return new Promise<Array<Record<string, any>>>((resolve) => {
    const messages: Array<Record<string, any>> = []
    const onMessage = (raw: unknown) => {
      messages.push(JSON.parse(String(raw)))
      if (messages.length >= count) {
        socket.removeListener("message", onMessage)
        resolve(messages)
      }
    }
    socket.on("message", onMessage)
  })
}

function expectNoWsJson(
  socket: {
    on: (event: string, listener: (raw: unknown) => void) => void
    removeListener: (event: string, listener: (raw: unknown) => void) => void
  },
  timeoutMs = 50,
) {
  return new Promise<void>((resolve, reject) => {
    const onMessage = (raw: unknown) => {
      cleanup()
      reject(new Error(`Unexpected websocket message: ${String(raw)}`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener("message", onMessage)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, timeoutMs)
    socket.on("message", onMessage)
  })
}

async function eventually(predicate: () => boolean | Promise<boolean>) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 1_000) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("Condition was not met")
}

function addStrokeOperation(
  clientOperationId: string,
  strokeId: string,
  x: number,
  y: number,
) {
  return {
    clientOperationId,
    type: "ADD_STROKE",
    strokeId,
    payload: {
      id: strokeId,
      colorArgb: 4278190080,
      width: 8,
      createdAt: 123,
      firstPoint: { x, y },
    },
    clientCreatedAt: new Date().toISOString(),
  }
}

function appendPointsOperation(
  clientOperationId: string,
  strokeId: string,
  points: Array<{ x: number; y: number }>,
) {
  return {
    clientOperationId,
    type: "APPEND_POINTS",
    strokeId,
    payload: { points },
    clientCreatedAt: new Date().toISOString(),
  }
}

function finishStrokeOperation(clientOperationId: string, strokeId: string) {
  return {
    clientOperationId,
    type: "FINISH_STROKE",
    strokeId,
    payload: {},
    clientCreatedAt: new Date().toISOString(),
  }
}

function deleteStrokeOperation(clientOperationId: string, strokeId: string) {
  return {
    clientOperationId,
    type: "DELETE_STROKE",
    strokeId,
    payload: {},
    clientCreatedAt: new Date().toISOString(),
  }
}

function clearCanvasOperation(clientOperationId: string) {
  return {
    clientOperationId,
    type: "CLEAR_CANVAS",
    strokeId: null,
    payload: {},
    clientCreatedAt: new Date().toISOString(),
  }
}

function addTextElementOperation(
  clientOperationId: string,
  elementId: string,
  text: string,
  x: number,
  y: number,
) {
  return {
    clientOperationId,
    type: "ADD_TEXT_ELEMENT",
    strokeId: elementId,
    payload: {
      id: elementId,
      text,
      createdAt: 123,
      center: { x, y },
      rotationRad: 0,
      scale: 1,
      boxWidth: 0.7,
      colorArgb: 4278190080,
      backgroundPillEnabled: false,
      font: "POPPINS",
      alignment: "CENTER",
    },
    clientCreatedAt: new Date().toISOString(),
  }
}

function updateTextElementOperation(
  clientOperationId: string,
  elementId: string,
  text: string,
  x: number,
  y: number,
) {
  return {
    clientOperationId,
    type: "UPDATE_TEXT_ELEMENT",
    strokeId: elementId,
    payload: {
      id: elementId,
      text,
      createdAt: 123,
      center: { x, y },
      rotationRad: 0,
      scale: 1,
      boxWidth: 0.7,
      colorArgb: 4278190080,
      backgroundPillEnabled: false,
      font: "POPPINS",
      alignment: "CENTER",
    },
    clientCreatedAt: new Date().toISOString(),
  }
}

function deleteTextElementOperation(clientOperationId: string, elementId: string) {
  return {
    clientOperationId,
    type: "DELETE_TEXT_ELEMENT",
    strokeId: elementId,
    payload: {},
    clientCreatedAt: new Date().toISOString(),
  }
}

function addStickerElementOperation(
  clientOperationId: string,
  elementId: string,
  packKey: string,
  packVersion: number,
  stickerId: string,
  x: number,
  y: number,
) {
  return {
    clientOperationId,
    type: "ADD_STICKER_ELEMENT",
    strokeId: elementId,
    payload: {
      id: elementId,
      createdAt: 123,
      center: { x, y },
      rotationRad: 0,
      scale: 0.22,
      packKey,
      packVersion,
      stickerId,
    },
    clientCreatedAt: new Date().toISOString(),
  }
}

function updateStickerElementOperation(
  clientOperationId: string,
  elementId: string,
  packKey: string,
  packVersion: number,
  stickerId: string,
  x: number,
  y: number,
) {
  return {
    clientOperationId,
    type: "UPDATE_STICKER_ELEMENT",
    strokeId: elementId,
    payload: {
      id: elementId,
      createdAt: 123,
      center: { x, y },
      rotationRad: 0,
      scale: 0.22,
      packKey,
      packVersion,
      stickerId,
    },
    clientCreatedAt: new Date().toISOString(),
  }
}

function deleteStickerElementOperation(clientOperationId: string, elementId: string) {
  return {
    clientOperationId,
    type: "DELETE_STICKER_ELEMENT",
    strokeId: elementId,
    payload: {},
    clientCreatedAt: new Date().toISOString(),
  }
}

function createMultipartPayload(input: {
  title: string
  description: string
  sortOrder: string
  published: string
  fileName: string
  contentType: string
  fileBody: Buffer
}) {
  const boundary = `----mulberry-${Date.now()}`
  const chunks: Buffer[] = []
  const appendField = (name: string, value: string) => {
    chunks.push(Buffer.from(`--${boundary}\r\n`))
    chunks.push(Buffer.from(`Content-Disposition: form-data; name="${name}"\r\n\r\n`))
    chunks.push(Buffer.from(`${value}\r\n`))
  }

  appendField("title", input.title)
  appendField("description", input.description)
  appendField("sortOrder", input.sortOrder)
  appendField("published", input.published)
  chunks.push(Buffer.from(`--${boundary}\r\n`))
  chunks.push(
    Buffer.from(
      `Content-Disposition: form-data; name="image"; filename="${input.fileName}"\r\n` +
        `Content-Type: ${input.contentType}\r\n\r\n`,
    ),
  )
  chunks.push(input.fileBody)
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`))

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

function createImageUploadPayload(fields: Record<string, string> = {}) {
  const boundary = `----mulberry-photo-${Date.now()}-${Math.random()}`
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64",
  )
  const body = Buffer.concat([
    ...Object.entries(fields).map(([name, value]) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
    ),
    Buffer.from(`--${boundary}\r\n`),
    Buffer.from(
      `Content-Disposition: form-data; name="image"; filename="avatar.png"\r\n` +
        `Content-Type: image/png\r\n\r\n`,
    ),
    png,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

function offsetDate(deltaDays: number): string {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + deltaDays)
  return date.toISOString().slice(0, 10)
}

class RecordingPushSender implements PushSender {
  readonly sentMessages: MulberryPushMessage[] = []
  readonly sentLiveActivities: ReactionLiveActivityMessage[] = []
  readonly invalidTokens = new Set<string>()
  /** Live Activity tokens APNs refuses, as for an activity that has ended. */
  readonly refusedLiveActivityTokens = new Set<string>()

  async sendLiveActivity(message: ReactionLiveActivityMessage) {
    this.sentLiveActivities.push(message)
    return !this.refusedLiveActivityTokens.has(message.liveActivityToken)
  }

  async send(message: MulberryPushMessage) {
    this.sentMessages.push(message)
    return {
      invalidTokens: message.tokens.filter((token) => this.invalidTokens.has(token)),
    }
  }
}

const adminHeaders = { "x-admin-password": "admin-password" }

class FakeRemoteConfig implements RemoteConfigClient {
  template: RemoteConfigTemplate = { conditions: [], parameters: {}, parameterGroups: {}, etag: "etag-0" }
  versions: Version[] = []

  async getTemplate(): Promise<RemoteConfigTemplate> {
    return structuredClone(this.template)
  }

  async publishTemplate(template: RemoteConfigTemplate): Promise<RemoteConfigTemplate> {
    const versionNumber = String(this.versions.length + 1)
    this.versions.unshift({ versionNumber, updateTime: new Date().toUTCString(), description: template.version?.description })
    this.template = { ...structuredClone(template), etag: `etag-${versionNumber}` }
    return this.template
  }

  async listVersions(): Promise<{ versions: Version[] }> {
    return { versions: this.versions }
  }
}

class RecordingWallpaperStorage implements WallpaperStorage {
  readonly uploadedPaths: string[] = []
  readonly removedPaths: string[] = []

  async upload(path: string): Promise<void> {
    this.uploadedPaths.push(path)
  }

  async remove(paths: string[]): Promise<void> {
    this.removedPaths.push(...paths)
  }

  publicUrl(path: string): string {
    return `https://storage.example.test/${path}`
  }
}

class FakeWallpaperImageProcessor implements WallpaperImageProcessor {
  async process(): Promise<ProcessedWallpaperImage> {
    return {
      width: 1440,
      height: 2560,
      dominantColor: "#B31329",
      thumbnail: Buffer.from("thumbnail"),
      preview: Buffer.from("preview"),
      full: Buffer.from("full"),
      contentType: "image/webp",
      extension: "webp",
    }
  }
}

/** Records widget reloads and answers each with `result`. */
class ScriptedWidgetPushSender implements WidgetPushSender {
  readonly sent: WidgetPushTarget[] = []
  result: WidgetPushResult = "sent"

  async reloadWidgets(target: WidgetPushTarget): Promise<WidgetPushResult> {
    this.sent.push(target)
    return this.result
  }
}
