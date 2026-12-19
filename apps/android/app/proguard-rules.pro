# Keep JSON handling (org.json is part of the platform, nothing to keep)
-dontwarn org.json.**

# Manifest components must survive shrinking.
-keep public class internet.becetti.app.MainActivity { *; }
-keep public class internet.becetti.app.BrowserActivity { *; }
-keep public class internet.becetti.app.PeersActivity { *; }
