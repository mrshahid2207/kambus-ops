plugins {
    alias(libs.plugins.android.application)
    id("com.google.gms.google-services")
}

// Only the release workflow sets these, see RELEASE.md. The password is never written to a file.
val releaseKey: String? = System.getenv("KAMBUS_KEYSTORE")

android {
    namespace = "com.example.kambus"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.kambus.ops"
        minSdk = 24
        targetSdk = 35
        versionCode = System.getenv("KAMBUS_VERSION_CODE")?.toInt() ?: 1
        versionName = System.getenv("KAMBUS_VERSION") ?: "1.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (releaseKey != null) {
            create("release") {
                storeFile = file(releaseKey)
                storePassword = System.getenv("KAMBUS_KEYSTORE_PASSWORD")
                keyAlias = "kambus"
                keyPassword = System.getenv("KAMBUS_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
    buildFeatures {
        buildConfig = true
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.core:core-splashscreen:1.0.1")
    implementation("androidx.webkit:webkit:1.12.0")
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // Testing
    testImplementation(libs.junit)
    testImplementation("org.json:json:20240303")
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)

    // Firebase Cloud Messaging
    implementation(platform("com.google.firebase:firebase-bom:34.17.0"))
    implementation("com.google.firebase:firebase-messaging")
}
