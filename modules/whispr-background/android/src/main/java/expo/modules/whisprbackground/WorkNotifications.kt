package expo.modules.whisprbackground

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlin.math.roundToInt

/** What the ongoing notification shows while work is running. */
internal data class WorkContent(
  val title: String,
  val text: String,
  /** 0..1, or null for a bar that only shows activity. */
  val progress: Double?,
  /** Opened when the notification is tapped; null opens the app. */
  val url: String?,
  /** Localized channel name, shown in the system's notification settings. */
  val channelName: String
)

/**
 * The two notifications of the module. Both are built and shown on the
 * phone; nothing is sent anywhere.
 */
internal object WorkNotifications {
  const val PROCESSING_ID = 4201

  private const val TAG = "WhisprBackground"
  private const val PROCESSING_CHANNEL = "whispr_processing"
  private const val READY_CHANNEL = "whispr_ready"
  private const val READY_TAG = "ready"

  /** The ongoing notification of the processing service. */
  fun processing(context: Context, content: WorkContent): Notification {
    ensureChannel(context, PROCESSING_CHANNEL, content.channelName, NotificationManager.IMPORTANCE_LOW)
    val builder = NotificationCompat.Builder(context, PROCESSING_CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_whispr)
      .setContentTitle(content.title)
      .setContentText(content.text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setShowWhen(false)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      // Without this Android 12+ may hold the notification back for ten seconds.
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(contentIntent(context, content.url, PROCESSING_ID))
    val progress = content.progress
    // NaN would make roundToInt throw.
    if (progress == null || progress.isNaN()) {
      builder.setProgress(0, 0, true)
    } else {
      // Rounded like the percent in the text beside it.
      builder.setProgress(100, (progress.coerceIn(0.0, 1.0) * 100).roundToInt(), false)
    }
    return builder.build()
  }

  /** Refreshes the ongoing notification of a service that is already running. */
  fun showProcessing(context: Context, content: WorkContent) {
    show(context, null, PROCESSING_ID, processing(context, content))
  }

  /** Removes the ongoing notification, in case one outlived its service. */
  fun cancelProcessing(context: Context) {
    try {
      manager(context).cancel(PROCESSING_ID)
    } catch (error: Exception) {
      Log.w(TAG, "Could not remove the notification", error)
    }
  }

  /** "Your note is ready". One per id: a later one for the same id replaces it. */
  fun showReady(context: Context, id: String, title: String, body: String, url: String?, channelName: String) {
    ensureChannel(context, READY_CHANNEL, channelName, NotificationManager.IMPORTANCE_DEFAULT)
    val notification = NotificationCompat.Builder(context, READY_CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_whispr)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setPriority(NotificationCompat.PRIORITY_DEFAULT)
      .setContentIntent(contentIntent(context, url, id.hashCode()))
      .build()
    show(context, READY_TAG, id.hashCode(), notification)
  }

  private fun show(context: Context, tag: String?, id: Int, notification: Notification) {
    try {
      // Without the notification permission (Android 13+) this is silently ignored.
      manager(context).notify(tag, id, notification)
    } catch (error: Exception) {
      Log.w(TAG, "Could not show a notification", error)
    }
  }

  private fun manager(context: Context): NotificationManager =
    context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  private fun ensureChannel(context: Context, id: String, name: String, importance: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val channel = NotificationChannel(id, name.ifBlank { id }, importance)
    channel.setShowBadge(importance > NotificationManager.IMPORTANCE_LOW)
    // Creating a channel that exists only updates its name, e.g. after a language change.
    manager(context).createNotificationChannel(channel)
  }

  /**
   * Opens the link inside this app only (the package is set explicitly), or
   * the app itself when there is no link.
   */
  private fun contentIntent(context: Context, url: String?, requestCode: Int): PendingIntent? {
    val intent = if (url != null) {
      Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(context.packageName)
    } else {
      context.packageManager.getLaunchIntentForPackage(context.packageName)
    } ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      requestCode,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}
