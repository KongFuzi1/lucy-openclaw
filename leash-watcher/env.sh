# Source this for the Android build toolchain. Added 2026-05-21.
export ANDROID_HOME=/home/mitser/Android/Sdk
export JAVA_HOME=$(ls -d /usr/lib/jvm/java-17-openjdk 2>/dev/null)
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/34.0.0:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
