plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "internet.becetti.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "internet.becetti.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 4
        versionName = "0.4.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    // No viewBinding / AndroidX: the app uses plain android.* framework classes
    // (see build-apk.sh for the Gradle-free build that needs no SDK download).
}

dependencies {
    // Intentionally empty: framework-only (android.app.Activity, org.json,
    // java.net.HttpURLConnection, android.webkit.WebView).
}
