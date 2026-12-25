plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

// CI writes the Firebase config for published builds; without it, push stays off.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

val forkUpdateRepository =
  providers.gradleProperty("forkUpdateRepository").orNull?.trim()
    ?: System.getenv("T3CODE_FORK_UPDATE_REPOSITORY")?.trim()
    ?: ""

android {
  namespace = "com.t3tools.nitrotrial"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "com.t3tools.nitrotrial"
    minSdk = 26
    targetSdk = 36
    versionCode = providers.gradleProperty("nitroVersionCode").orNull?.toInt() ?: 1
    versionName = providers.gradleProperty("nitroVersionName").orNull ?: "1.0"
    val forkUpdateFeedUrl =
      providers.gradleProperty("forkUpdateFeedUrl").orNull?.trim()
        ?: System.getenv("T3CODE_FORK_UPDATE_FEED_URL")?.trim()
        ?: ""
    manifestPlaceholders["forkUpdateRepository"] = forkUpdateRepository
    manifestPlaceholders["forkUpdateFeedUrl"] = forkUpdateFeedUrl
    if (forkUpdateRepository.isNotEmpty() || forkUpdateFeedUrl.isNotEmpty()) {
      sourceSets["debug"].manifest.srcFile("src/forkUpdater/AndroidManifest.xml")
      sourceSets["release"].manifest.srcFile("src/forkUpdater/AndroidManifest.xml")
    }
  }
  sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")
  signingConfigs {
    getByName("debug") {
      storeFile = file("debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
    // Published builds sign with the release key from CI; local builds keep the debug key.
    System.getenv("NITRO_ANDROID_KEYSTORE_PATH")?.let { path ->
      create("release") {
        storeFile = file(path)
        storePassword = System.getenv("NITRO_ANDROID_KEYSTORE_PASSWORD")
        keyAlias = System.getenv("NITRO_ANDROID_KEY_ALIAS")
        keyPassword = System.getenv("NITRO_ANDROID_KEY_PASSWORD")
      }
    }
  }
  buildTypes {
    getByName("debug") {
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}

val cliReleaseRepository =
  forkUpdateRepository.ifEmpty {
    System.getenv("T3CODE_DESKTOP_UPDATE_REPOSITORY")?.trim()?.ifEmpty { null }
      ?: System.getenv("GITHUB_REPOSITORY")?.trim()?.ifEmpty { null }
      ?: ""
  }

rootProject.project(":runtime").tasks.withType<org.gradle.api.tasks.Exec>().configureEach {
  if (name.startsWith("bundle") && name.endsWith("JavaScript")) {
    inputs.property("cliReleaseRepository", cliReleaseRepository)
    environment("T3CODE_FORK_UPDATE_REPOSITORY", cliReleaseRepository)
  }
}
