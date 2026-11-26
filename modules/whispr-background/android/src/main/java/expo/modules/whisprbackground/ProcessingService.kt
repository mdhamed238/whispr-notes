package expo.modules.whisprbackground

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Keeps the process alive, and the CPU awake, while the app transcribes and
 * summarizes a recording off screen. It does no work itself: the work runs
 * in JavaScript, which starts and stops this service around it.
 *
 * Android only lets a foreground service start while the app is visible, so
 * the JavaScript side starts it as soon as there is work, not when the app
 * leaves the screen. The system limits this kind of service to six hours in
 * twenty-four and calls [onTimeout] when they are used up.
 *
 * [start], [update] and [stop] are called on the main thread, like the
 * service's own callbacks, so none of them can interleave with another.
 */
class ProcessingService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null

  // startForeground has been called. Until then the service must not be
  // stopped: Android kills an app whose foreground service stops first.
  private var inForeground = false

  // The service is stopping because the app asked it to.
  private var finishing = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // startForeground must follow startForegroundService within seconds,
    // even when a stop has already been asked for.
    val shown = content ?: WorkContent("", "", null, null, "")
    try {
      val notification = WorkNotifications.processing(this, shown)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(WorkNotifications.PROCESSING_ID, notification, foregroundType())
      } else {
        startForeground(WorkNotifications.PROCESSING_ID, notification)
      }
    } catch (error: Exception) {
      // The app left the screen in between, or today's time limit is used up.
      Log.w(TAG, "Could not enter the foreground", error)
      onStopped?.invoke()
      finish()
      return START_NOT_STICKY
    }
    inForeground = true
    if (stopRequested) {
      finish()
      return START_NOT_STICKY
    }
    acquireWakeLock()
    return START_NOT_STICKY
  }

  /** Android 15+: the daily limit for this kind of service has been reached. */
  override fun onTimeout(startId: Int, fgsType: Int) {
    Log.w(TAG, "The foreground service time limit was reached")
    onStopped?.invoke()
    finish()
  }

  override fun onDestroy() {
    releaseWakeLock()
    if (instance === this) instance = null
    // Ended by the system rather than by the app: the task was swiped away
    // (stopWithTask), or the process is being reclaimed. Say so, so that the
    // service is started again when the app is next on screen.
    if (!finishing) onStopped?.invoke()
    super.onDestroy()
  }

  private fun foregroundType(): Int =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING
    } else {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
    }

  private fun acquireWakeLock() {
    if (wakeLock?.isHeld == true) return
    try {
      val power = getSystemService(Context.POWER_SERVICE) as PowerManager
      val lock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WhisprNotes:processing")
      lock.setReferenceCounted(false)
      // Never held longer than the service is allowed to run.
      lock.acquire(WAKE_LOCK_TIMEOUT_MS)
      wakeLock = lock
    } catch (error: Exception) {
      Log.w(TAG, "Could not take a wake lock", error)
    }
  }

  private fun releaseWakeLock() {
    try {
      if (wakeLock?.isHeld == true) wakeLock?.release()
    } catch (error: Exception) {
      Log.w(TAG, "Could not release the wake lock", error)
    }
    wakeLock = null
  }

  private fun finish() {
    finishing = true
    // From here on a new start must create a new service.
    if (instance === this) instance = null
    releaseWakeLock()
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  companion object {
    private const val TAG = "WhisprBackground"
    private const val WAKE_LOCK_TIMEOUT_MS = 6L * 60 * 60 * 1000

    /** Must match the task registered in the module's index.ts. */
    const val HEADLESS_TASK = "WhisprBackgroundWork"

    @Volatile private var instance: ProcessingService? = null

    @Volatile private var content: WorkContent? = null

    @Volatile private var stopRequested = false

    /** Called when the system ends the service by itself, or refuses to let it run. */
    @Volatile internal var onStopped: (() -> Unit)? = null

    /**
     * Starts the service, or refreshes its notification when it is running.
     * False when the system refuses: the app is not visible.
     */
    internal fun start(context: Context, work: WorkContent): Boolean {
      content = work
      stopRequested = false
      val running = instance
      if (running != null) {
        // One that is still on its way to the foreground shows `content` when it gets there.
        if (running.inForeground) WorkNotifications.showProcessing(running, work)
        return true
      }
      return try {
        ContextCompat.startForegroundService(context, Intent(context, ProcessingService::class.java))
        true
      } catch (error: Exception) {
        Log.w(TAG, "Could not start the processing service", error)
        false
      }
    }

    internal fun update(context: Context, work: WorkContent) {
      content = work
      if (instance?.inForeground == true && !stopRequested) WorkNotifications.showProcessing(context, work)
    }

    /**
     * Stops the service. One that has not reached the foreground yet (started
     * a moment ago) is left to get there: onStartCommand stops it right after
     * its mandatory startForeground call.
     */
    internal fun stop(context: Context?) {
      stopRequested = true
      onMainThread {
        // A start that arrived in the meantime keeps the service.
        if (stopRequested) {
          val running = instance
          if (running == null) {
            if (context != null) WorkNotifications.cancelProcessing(context)
          } else if (running.inForeground) {
            running.finish()
          }
        }
      }
    }

    private fun onMainThread(block: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) block() else Handler(Looper.getMainLooper()).post(block)
    }
  }
}
