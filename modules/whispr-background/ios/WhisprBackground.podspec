Pod::Spec.new do |s|
  s.name           = 'WhisprBackground'
  s.version        = '1.0.0'
  s.summary        = 'Keeps WhisprNotes working briefly after it leaves the screen.'
  s.description    = 'Holds a background task while a recording is transcribed and summarized on the device.'
  s.license        = 'UNLICENSED'
  s.author         = 'WhisprNotes'
  s.homepage       = 'https://whisprnotes-app.vercel.app'
  s.platforms      = {
    :ios => '17.0'
  }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Swift/Objective-C compatibility
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
