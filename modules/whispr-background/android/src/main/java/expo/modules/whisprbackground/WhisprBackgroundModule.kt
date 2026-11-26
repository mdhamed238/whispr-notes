package expo.modules.whisprbackground

import android.content.Context
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val TAG = "WhisprBackground"
private const val WORK_STOPPED_EVENT = "onWorkStopped"

class WhisprBackgroundModule : Module() {
  // Only touched on the UI thread.
  private var headlessTaskId: Int? = null

  private val context: Context
    get() = requireNotNull(appContext.reactContext) { "React Application Context is null" }

  override fun definition() = ModuleDefinition {
    Name("WhisprBackground")

    Events(WORK_STOPPED_EVENT)

    OnCreate {
      ProcessingService.onStopped = {
        stopHeadlessTask()
        sendEvent(WORK_STOPPED_EVENT, mapOf<String, Any?>())
      }
    }

    OnDestroy {
      ProcessingService.onStopped = null
      stopHeadlessTask()
      ProcessingService.stop()
    }

    AsyncFunction("startWork") { title: String, text: String, progress: Double?, url: String?, channelName: String ->
      val started = ProcessingService.start(context, WorkContent(title, text, progress, url, channelName))
      if (started) startHeadlessTask()
      started
    }

    AsyncFunction("updateWork") { title: String, text: String, progress: Double?, url: String?, channelName: String ->
      ProcessingService.update(context, WorkContent(title, text, progress, url, channelName))
    }

    AsyncFunction("stopWork") {
      stopHeadlessTask()
      ProcessingService.stop()
    }

    AsyncFunction("notify") { id: String, title: String, body: String, url: String?, channelName: String ->
      WorkNotifications.showReady(context, id, title, body, url, channelName)
    }
  }

  /**
   * React Native stops JavaScript timers when the activity is paused unless
   * a headless task is active. This one stays open for as long as the
   * service runs, so the work's timers keep firing off screen.
   */
  private fun startHeadlessTask() {
    val reactContext = appContext.reactContext as? ReactContext ?: return
    UiThreadUtil.runOnUiThread {
      if (headlessTaskId == null) {
        try {
          val config = HeadlessJsTaskConfig(ProcessingService.HEADLESS_TASK, Arguments.createMap(), 0L, true)
          headlessTaskId = HeadlessJsTaskContext.getInstance(reactContext).startTask(config)
        } catch (error: Exception) {
          Log.w(TAG, "Could not start the headless task", error)
        }
      }
    }
  }

  private fun stopHeadlessTask() {
    val reactContext = appContext.reactContext as? ReactContext ?: return
    UiThreadUtil.runOnUiThread {
      val taskId = headlessTaskId
      headlessTaskId = null
      if (taskId != null) {
        try {
          HeadlessJsTaskContext.getInstance(reactContext).finishTask(taskId)
        } catch (error: Exception) {
          Log.w(TAG, "Could not finish the headless task", error)
        }
      }
    }
  }
}
