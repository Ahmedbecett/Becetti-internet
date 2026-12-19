package internet.becetti.app

/**
 * FREEWEB gateway directory — "internet from around the world".
 *
 * A portable, people-to-people list of *authorised* gateways/stations that
 * work without a SIM data plan. Each line is one of:
 *
 *     name | host:port | note
 *     name | line://host:port | note     (satellite hub / modem bridge)
 *     host:port
 *     ws://host:port
 *     line://host:port
 *
 * Lines starting with '#' are comments. The directory is stored in the app's
 * SharedPreferences, so the same file works on any phone and can be fed from a
 * station's GET /__directory or copied by hand.
 *
 * Nothing here invents addresses: only what an operator/community published is
 * dialled.
 */
object GatewayDirectory {

    data class Entry(val name: String, val host: String, val port: Int, val transport: String, val note: String = "") {
        /** Stable identity of an address: host:port:transport (nodeId is only known after handshake). */
        val key: String get() = "${transport}://$host:$port"
    }

    // ---- parser (same rules as the desktop CLI, covered by interop.sh) ----

    data class ParseResult(val entries: List<Entry>, val errors: List<String>)

    const val DEFAULT_PORT = 46656

        private val HOST_RE = Regex("^[A-Za-z0-9]([A-Za-z0-9.-]{0,253})[A-Za-z0-9]?$")

        fun parse(text: String): ParseResult {
            val out = LinkedHashMap<String, Entry>()
            val errors = ArrayList<String>()
            var lineNo = 0
            for (rawLine in text.lines()) {
                lineNo++
                val line = rawLine.trim()
                if (line.isEmpty() || line.startsWith("#")) continue
                val parts = line.split("|").map { it.trim() }
                var name = ""
                var addr = ""
                var note = ""
                when {
                    parts.size >= 2 -> {
                        name = parts[0]; addr = parts[1]; note = if (parts.size >= 3) parts[2] else ""
                    }
                    else -> addr = parts[0]
                }
                val e = parseAddress(addr, name, note)
                if (e == null) {
                    errors.add("line $lineNo: not a valid host:port")
                } else {
                    if (!out.containsKey(e.key)) out[e.key] = e
                }
            }
            return ParseResult(out.values.toList(), errors)
        }

        private fun parseAddress(addr: String, name: String, note: String): Entry? {
            var a = addr.trim()
            var transport = FunpTransportKind.WS
            if (a.startsWith("line://", ignoreCase = true)) {
                transport = FunpTransportKind.LINE; a = a.substring(7)
            } else if (a.startsWith("ws://", ignoreCase = true)) {
                a = a.substring(5)
            } else if (a.startsWith("wss://", ignoreCase = true)) {
                a = a.substring(6)
            } else if (a.startsWith("http://", ignoreCase = true)) {
                a = a.substring(7)
            } else if (a.startsWith("https://", ignoreCase = true)) {
                a = a.substring(8)
            }
            val slash = a.indexOf('/')
            if (slash >= 0) a = a.substring(0, slash)
            if (a.isEmpty()) return null
            var host = a
            var port = DEFAULT_PORT
            // IPv6 [::1]:port
            if (a.startsWith("[")) {
                val close = a.indexOf(']')
                if (close < 0) return null
                host = a.substring(1, close)
                val rest = a.substring(close + 1)
                if (rest.startsWith(":")) {
                    port = rest.substring(1).toIntOrNull() ?: return null
                }
            } else {
                val colon = a.lastIndexOf(':')
                if (colon >= 0 && a.indexOf(':') == colon) {
                    host = a.substring(0, colon)
                    port = a.substring(colon + 1).toIntOrNull() ?: return null
                } else if (a.indexOf(':') >= 0) {
                    // bare IPv6 literal without brackets
                    host = a
                }
            }
            host = host.lowercase()
            if (host.isEmpty() || !HOST_RE.matches(host)) return null
            if (port < 1 || port > 65535) return null
            return Entry(name.ifEmpty { host }, host, port, transport, note)
        }

        /** Read a station's JSON directory ({"entries":[{name,host,port,transport,note}]}). */
        fun parseJson(text: String): List<Entry> {
            return try {
                val root = Json.parse(text)
                val arr: List<Any?> = when (root) {
                    is List<*> -> root
                    is Map<*, *> -> (root["entries"] as? List<*>) ?: emptyList<Any?>()
                    else -> emptyList<Any?>()
                }
                val out = LinkedHashMap<String, Entry>()
                for (item in arr) {
                    val m = item as? Map<*, *> ?: continue
                    val host = (m["host"] ?: "").toString().trim()
                    val port = (m["port"] as? Number)?.toInt() ?: DEFAULT_PORT
                    val transport = (m["transport"] ?: FunpTransportKind.WS).toString()
                    val e = parseAddress(
                        (if (transport == FunpTransportKind.LINE) "line://" else "") + host + ":" + port,
                        (m["name"] ?: host).toString(),
                        (m["note"] ?: "").toString(),
                    )
                    if (e != null && !out.containsKey(e.key)) out[e.key] = e
                }
                out.values.toList()
            } catch (e: Throwable) {
                emptyList()
            }
        }

        fun format(entries: List<Entry>): String {
            val sb = StringBuilder()
            sb.append("# FREEWEB directory v1\n# name | host:port | note\n")
            for (e in entries) {
                val scheme = if (e.transport == FunpTransportKind.LINE) "line://" else ""
                sb.append(e.name).append(" | ").append(scheme).append(e.host).append(':').append(e.port)
                if (e.note.isNotEmpty()) sb.append(" | ").append(e.note)
                sb.append('\n')
            }
            return sb.toString()
        }

        /** Convert a discovered LAN station into a directory entry keyed by address. */
        fun fromStation(name: String, host: String, port: Int): Entry =
            Entry(name, host, port, FunpTransportKind.WS)
}
