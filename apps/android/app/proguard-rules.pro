# Keep RelayZero JS bridge methods
-keepclassmembers class app.relayzero.android.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
