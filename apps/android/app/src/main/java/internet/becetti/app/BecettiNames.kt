package internet.becetti.app

/**
 * Pure URL/name helpers (no Android imports) so they can be unit-tested on a
 * plain JVM with kotlinc (see apps/android/test/NamingTest.kt).
 */
object BecettiNames {

    private val LABEL = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
    private val TLD = setOf("becetti", "freeweb", "bns")

    /**
     * True when [raw] targets the in-mesh Becetti Web rather than the public
     * internet. Accepts:
     *   welcome                    (bare label)
     *   welcome.becetti            (BNS name)
     *   welcome.becetti/about.html (BNS name + path)
     *   becetti://welcome.becetti/about
     *   http://welcome.becetti/about   (what a WebView produces for relative links)
     * Returns false for real internet hosts (example.com, https://1.1.1.1, …).
     */
    fun isBecettiName(raw: String): Boolean {
        val s = raw.trim()
        if (s.isEmpty()) return false
        if (s.startsWith("becetti://", true)) return true
        var rest = s
        var hadHttp = false
        for (scheme in listOf("http://", "https://")) {
            if (rest.startsWith(scheme, true)) {
                rest = rest.substring(scheme.length)
                hadHttp = true
                break
            }
        }
        val authority = rest.substringBefore('/').substringBefore('?').substringBefore('#').substringAfterLast('@')
        val host = authority.substringBefore(':').lowercase()
        if (host.isEmpty()) return false
        val parts = host.split('.')
        if (parts.size == 1) {
            // A bare label is only in-mesh when it was NOT written as an http(s) URL.
            return !hadHttp && LABEL.matches(parts[0])
        }
        return parts.size == 2 && parts[1] in TLD && LABEL.matches(parts[0])
    }

    /** Split a Becetti target into (canonical name, path). */
    fun parseBecetti(raw: String): Pair<String, String> {
        var s = raw.trim()
        for (scheme in listOf("becetti://", "http://", "https://")) {
            if (s.startsWith(scheme, true)) {
                s = s.substring(scheme.length)
                break
            }
        }
        val slash = s.indexOf('/')
        val q = s.indexOf('?')
        val h = s.indexOf('#')
        // path starts at the first '/', '?' or '#' — whichever comes first
        val cut = listOf(slash, q, h).filter { it >= 0 }.minOrNull() ?: s.length
        var name = s.substring(0, cut).lowercase()
        var path = if (cut == s.length) "/" else s.substring(cut)
        if (path.startsWith("?") || path.startsWith("#")) path = "/" + path
        if (!name.contains('.')) name += ".becetti"
        return name to path
    }
}
