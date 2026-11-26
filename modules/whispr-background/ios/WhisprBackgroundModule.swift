import ExpoModulesCore
import UIKit

/**
 Holds a background task while the app transcribes and summarizes, which
 gives it about half a minute after it leaves the screen instead of a few
 seconds. Longer work waits for the app to come back.

 The Android side also shows notifications; here those calls do nothing.
 */
public final class WhisprBackgroundModule: Module {
  // Only touched on the main queue.
  private var task: UIBackgroundTaskIdentifier = .invalid

  public func definition() -> ModuleDefinition {
    Name("WhisprBackground")

    Events("onWorkStopped")

    AsyncFunction("startWork") { (_: String, _: String, _: Double?, _: String?, _: String) -> Bool in
      self.begin()
      return true
    }
    .runOnQueue(.main)

    AsyncFunction("updateWork") { (_: String, _: String, _: Double?, _: String?, _: String) in
    }

    AsyncFunction("stopWork") {
      self.end()
    }
    .runOnQueue(.main)

    AsyncFunction("notify") { (_: String, _: String, _: String, _: String?, _: String) in
    }

    OnDestroy {
      DispatchQueue.main.async {
        self.end()
      }
    }
  }

  private func begin() {
    guard task == .invalid else {
      return
    }
    // The handler runs on the main queue when the time is nearly up. The
    // JavaScript side is told, so it asks again when the app is next on screen.
    task = UIApplication.shared.beginBackgroundTask(withName: "WhisprNotes processing") { [weak self] in
      self?.end()
      self?.sendEvent("onWorkStopped", [:])
    }
  }

  private func end() {
    guard task != .invalid else {
      return
    }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
