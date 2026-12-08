plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "app.relayzero.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.relayzero.android"
        minSdk = 26
        targetSdk = 35
        versionCode = 3
        versionName = "1.0.3"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.1")
}

val syncWebAssets by tasks.registering(Sync::class) {
    val webDist = file("../../web/dist")
    onlyIf { webDist.exists() }
    from(webDist)
    into("src/main/assets/web")
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}
