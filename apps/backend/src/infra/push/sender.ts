import { getMessaging, type AndroidNotification, type Messaging, type ApnsConfig, type ApsAlert } from "firebase-admin/messaging"
import type { DevicePlatform } from "../../contracts/devices.js"
import { firebaseApp, type FirebaseCredentials } from "../firebase/app.js"
import type {
  AnniversaryReminderPushPayload,
  MulberryPushMessage,
  PushSendResult,
  PushSender,
  ReactionLiveActivityMessage,
} from "./types.js"

export class NoopPushSender implements PushSender {
  readonly sentMessages: MulberryPushMessage[] = []
  readonly sentLiveActivities: ReactionLiveActivityMessage[] = []

  async send(message: MulberryPushMessage): Promise<PushSendResult> {
    this.sentMessages.push(message)
    return { invalidTokens: [] }
  }

  async sendLiveActivity(message: ReactionLiveActivityMessage): Promise<boolean> {
    this.sentLiveActivities.push(message)
    return true
  }
}

type ApplePlatform = Exclude<DevicePlatform, "ANDROID">

export function createPushSender(credentials: FirebaseCredentials): PushSender {
  const app = firebaseApp(credentials)
  return app ? new FirebaseAdminPushSender(getMessaging(app)) : new NoopPushSender()
}

export class FirebaseAdminPushSender implements PushSender {
  constructor(private readonly messaging: Messaging) {}

  async send(message: MulberryPushMessage): Promise<PushSendResult> {
    // Macs take their own Apple payload; Android ignores the Apple one, so it goes with the iPhones'.
    const macs = new Set(message.macTokens ?? [])
    const groups: { platform: ApplePlatform; tokens: string[] }[] = [
      { platform: "IOS", tokens: message.tokens.filter((token) => !macs.has(token)) },
      { platform: "MACOS", tokens: message.tokens.filter((token) => macs.has(token)) },
    ]
    const invalidTokens: string[] = []
    const notification = androidNotification(message)
    for (const group of groups) {
      if (group.tokens.length === 0) continue
      const result = await this.messaging.sendEachForMulticast({
        tokens: group.tokens,
        data: { ...message.data },
        android: {
          priority: message.android.priority,
          collapseKey: message.android.collapseKey,
          ttl: message.android.ttlMs,
          ...(notification ? { notification } : {}),
        },
        apns: applePushConfiguration(message, group.platform),
      })
      result.responses.forEach((response, index) => {
        if (!response.success && isPermanentTokenError(response.error?.code)) invalidTokens.push(group.tokens[index])
      })
    }
    return { invalidTokens }
  }

  async sendLiveActivity(message: ReactionLiveActivityMessage): Promise<boolean> {
    try {
      await this.messaging.send({ token: message.token, apns: reactionLiveActivityConfiguration(message) })
      return true
    } catch (error) {
      console.warn("[push] reaction live activity refused", {
        event: message.event,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }
}

/** The partner's name for an alert, or nothing when only the "Your partner" stand-in is known. */
function knownName(name: string | undefined): string | undefined {
  const trimmed = name?.trim()
  return trimmed && trimmed !== "Your partner" ? trimmed : undefined
}

/** The anniversary reminder's words, the same on every platform. */
export function anniversaryReminderAlert(data: AnniversaryReminderPushPayload): { title: string; body: string } {
  const name = knownName(data.partnerDisplayName)
  const years = Number(data.years)
  const span = years === 1 ? "1 year" : `${years} years`
  return {
    title: "Happy anniversary",
    body: `${span} ${name ? `with ${name}` : "together"} today. Share your lock screen in the anniversary frame.`,
  }
}

/** Android's channel and status-bar icon for reminders, as the app defines them. */
const ANDROID_REMINDER_CHANNEL_ID = "draw_reminders"
const ANDROID_NOTIFICATION_ICON = "brand_iconmark_white"

/**
 * The notification Android shows by itself, for pushes the app doesn't draw. Android apps build
 * every other notification from the data, and ignore types they don't know, so a new reminder
 * reaches apps already installed this way. The system shows it only while the app is in the
 * background, which is when a reminder is needed.
 */
export function androidNotification(message: MulberryPushMessage): AndroidNotification | undefined {
  if (message.data.type !== "ANNIVERSARY_REMINDER") return undefined
  return {
    ...anniversaryReminderAlert(message.data),
    channelId: ANDROID_REMINDER_CHANNEL_ID,
    icon: ANDROID_NOTIFICATION_ICON,
    tag: message.android.collapseKey,
  }
}

/** Keep Android's data-only delivery intact. iPhones receive a quiet visible canvas alert because
 * the user's Shortcuts trigger cannot use silent pushes. A Mac draws the canvas on the desktop
 * itself, so canvas changes reach it silently, only to catch up. */
export function applePushConfiguration(message: MulberryPushMessage, platform: ApplePlatform = "IOS"): ApnsConfig {
  const data = message.data
  const headers = {
    "apns-collapse-id": message.android.collapseKey.slice(0, 64),
    "apns-expiration": String(Math.floor((Date.now() + message.android.ttlMs) / 1_000)),
  }
  const background: ApnsConfig = {
    headers: { ...headers, "apns-push-type": "background", "apns-priority": "5" },
    payload: { aps: { contentAvailable: true } },
  }
  if (platform === "MACOS" && (data.type === "CANVAS_UPDATED" || data.type === "CANVAS_NUDGE")) return background
  let alert: { title: string; body: string } | undefined
  switch (data.type) {
    case "CANVAS_UPDATED":
      alert = { title: "Mulberry canvas updated", body: "Your wallpaper update is ready." }
      break
    case "PAIRING_CONFIRMED": {
      const name = knownName(data.actorDisplayName)
      alert = { title: name ? `You’re paired with ${name}` : "You’re paired", body: "Draw them something to say hello." }
      break
    }
    case "PAIRING_DISCONNECTED": {
      const name = knownName(data.actorDisplayName)
      alert = {
        title: name ? `You’re no longer paired with ${name}` : "You’re no longer paired",
        body: "Your canvas is no longer shared.",
      }
      break
    }
    case "DRAW_REMINDER": {
      const name = knownName(data.partnerDisplayName)
      alert = {
        title: `Draw ${name ?? "them"} something cute`,
        body: "They’ll see it next time they look at their phone.",
      }
      break
    }
    case "ANNIVERSARY_REMINDER":
      alert = anniversaryReminderAlert(data)
      break
    default:
      // Reactions and visibility changes are fetched by the app; an iPhone's reactions also show in
      // their Live Activity, which is pushed separately. An anniversary change only refreshes the
      // "Time together" widgets, on iPhones and Macs alike. The canvas nudge is Android's
      // partner-doodle alert: an iPhone's wallpaper already follows the canvas update push.
      return background
  }
  // Joining and ending a pairing and the anniversary show as banners; the rest arrive quietly in
  // Notification Center.
  const banner = data.type === "PAIRING_CONFIRMED" || data.type === "PAIRING_DISCONNECTED" || data.type === "ANNIVERSARY_REMINDER"
  return {
    headers: { ...headers, "apns-push-type": "alert", "apns-priority": "10" },
    payload: {
      aps: {
        alert,
        threadId: threadId(data.type),
        "interruption-level": banner ? "active" : "passive",
      },
    },
  }
}

function threadId(type: MulberryPushMessage["data"]["type"]): string {
  if (type === "CANVAS_UPDATED") return "mulberry-wallpaper"
  if (type === "ANNIVERSARY_REMINDER") return "mulberry-anniversary"
  return "mulberry-account"
}

/** How long a reaction stays fresh in the Dynamic Island, as when the app shows it. */
const REACTION_ACTIVITY_FRESH_SECONDS = 5 * 60

/** The Live Activity push FCM forwards to APNs; FCM sets its push type and topic. Starting it
 * names the Swift type the iPhone decodes; an update carries the content alone. No end event is
 * ever sent: the activity stays until the reactions are seen in the app. */
export function reactionLiveActivityConfiguration(message: ReactionLiveActivityMessage, now = Date.now()): ApnsConfig {
  const timestamp = Math.floor(now / 1_000)
  const alert: ApsAlert & { sound: string } = { ...message.alert, sound: "default" }
  const start = message.event === "start"
    ? { "attributes-type": "ReactionActivityAttributes", attributes: { partnerName: message.partnerName } }
    : {}
  return {
    liveActivityToken: message.liveActivityToken,
    headers: { "apns-priority": "10" },
    payload: {
      aps: {
        timestamp,
        event: message.event,
        "content-state": message.contentState,
        "stale-date": timestamp + REACTION_ACTIVITY_FRESH_SECONDS,
        alert,
        ...start,
      },
    },
  }
}

function isPermanentTokenError(code: string | undefined): boolean {
  return code === "messaging/invalid-registration-token" ||
    code === "messaging/registration-token-not-registered"
}

