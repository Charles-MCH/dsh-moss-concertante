# MOSS Concertante keeps its debug/release builds unminified by default. Rules below are only
# relevant if minification is enabled later.

# OkHttp
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# org.json is provided by the Android platform.
-dontwarn org.json.**
