package internet.becetti.app

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** Persisted settings: where the local FUNP daemon API lives. */
class Settings(context: Context) {
    private val prefs: SharedPreferences =
        context.getSharedPreferences("becetti", Context.MODE_PRIVATE)

    var apiBase: String
        get() = prefs.getString("api_base", DEFAULT_API) ?: DEFAULT_API
        set(value) = prefs.edit().putString("api_base", value.trimEnd('/')).apply()

    companion object {
        /** Default: FUNP daemon on the same device reachable via `adb forward tcp:46657 tcp:46657`. */
        const val DEFAULT_API = "http://127.0.0.1:46657"
    }
}

data class NodeStatus(
    val nodeId: String,
    val name: String,
    val listening: String?,
    val linkCount: Int,
    val nodeCount: Int,
    val gatewayCount: Int,
    val gatewayNames: List<String>,
    val rttMs: Double,
    val packetsSent: Long,
    val packetsReceived: Long,
    val packetsForwarded: Long,
    val bytesSentHuman: String,
    val requestsOk: Long,
    val nameCount: Int = 0,
    val discoveryEnabled: Boolean = false,
)

data class LinkInfo(val nodeId: String, val direction: String, val rttMs: Int, val address: String)

data class GatewayInfo(
    val nodeId: String,
    val name: String,
    val allowedHosts: String,
    val cost: Double?,
    val healthy: Boolean = true,
    val load: Int = 0,
    val latencyMs: Int? = null,
)

data class PeerInfo(val address: String, val connected: Boolean, val failures: Int)

data class NameRecord(val name: String, val nodeId: String, val site: String)

sealed class FetchResult {
    data class Ok(
        val status: Int,
        val contentType: String,
        val bytes: ByteArray,
        val viaNodeId: String?,
        val elapsedMs: Long,
    ) : FetchResult()

    data class Error(val message: String) : FetchResult()
}

class BecettiApi(private val base: String) {

    private fun get(path: String, connectTimeoutMs: Int = 4000, readTimeoutMs: Int = 30000): HttpURLConnection {
        val url = URL(base + path)
        val conn = url.openConnection() as HttpURLConnection
        conn.connectTimeout = connectTimeoutMs
        conn.readTimeout = readTimeoutMs
        conn.requestMethod = "GET"
        conn.setRequestProperty("Accept", "application/json")
        return conn
    }

    private fun readAll(input: InputStream): ByteArray =
        input.use { it.readBytes() }

    suspend fun status(): NodeStatus = withContext(Dispatchers.IO) {
        val conn = get("/api/status")
        val body = conn.inputStream.bufferedReader().use(BufferedReader::readText)
        val j = JSONObject(body)
        val stats = j.optJSONObject("stats") ?: JSONObject()
        val links = j.optJSONArray("links") ?: JSONArray()
        val topology = j.optJSONObject("topology") ?: JSONObject()
        val nodes = topology.optJSONArray("nodes") ?: JSONArray()
        val gws = j.optJSONArray("gateways") ?: JSONArray()
        val gwNames = ArrayList<String>()
        for (i in 0 until gws.length()) {
            val g = gws.getJSONObject(i)
            val info = g.optJSONObject("info")
            gwNames.add(info?.optString("name", "") ?: "")
        }
        NodeStatus(
            nodeId = j.optString("nodeId"),
            name = j.optString("name"),
            listening = if (j.isNull("listening")) null else j.optString("listening"),
            linkCount = links.length(),
            nodeCount = nodes.length(),
            gatewayCount = gws.length(),
            gatewayNames = gwNames,
            rttMs = stats.optDouble("rttMs", 0.0),
            packetsSent = stats.optLong("packetsSent"),
            packetsReceived = stats.optLong("packetsReceived"),
            packetsForwarded = stats.optLong("packetsForwarded"),
            bytesSentHuman = stats.optString("bytesSentHuman"),
            requestsOk = stats.optLong("requestsOk"),
            nameCount = j.optJSONArray("names")?.length() ?: 0,
            discoveryEnabled = j.optJSONObject("discovery")?.optBoolean("enabled", false) ?: false,
        )
    }

    suspend fun links(): List<LinkInfo> = withContext(Dispatchers.IO) {
        val conn = get("/api/status")
        val j = JSONObject(conn.inputStream.bufferedReader().readText())
        val arr = j.optJSONArray("links") ?: JSONArray()
        val out = ArrayList<LinkInfo>()
        for (i in 0 until arr.length()) {
            val l = arr.getJSONObject(i)
            out.add(
                LinkInfo(
                    nodeId = l.optString("nodeId"),
                    direction = l.optString("direction"),
                    rttMs = l.optInt("rttMs"),
                    address = l.optString("address"),
                ),
            )
        }
        out
    }

    suspend fun gateways(): List<GatewayInfo> = withContext(Dispatchers.IO) {
        val conn = get("/api/gateways")
        val arr = JSONArray(conn.inputStream.bufferedReader().readText())
        val out = ArrayList<GatewayInfo>()
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            val info = g.optJSONObject("info")
            val health = g.optJSONObject("health")
            out.add(
                GatewayInfo(
                    nodeId = g.optString("nodeId"),
                    name = info?.optString("name", "") ?: "",
                    allowedHosts = info?.optString("allowedHostsPattern", "*") ?: "*",
                    cost = if (g.isNull("cost")) null else g.optDouble("cost"),
                    healthy = health?.optBoolean("ok", true) ?: true,
                    load = health?.optInt("load", 0) ?: 0,
                    latencyMs = if (health == null || health.isNull("latencyMs")) null else health.optInt("latencyMs"),
                ),
            )
        }
        out
    }

    suspend fun peers(): List<PeerInfo> = withContext(Dispatchers.IO) {
        val conn = get("/api/peers")
        val arr = JSONArray(conn.inputStream.bufferedReader().readText())
        val out = ArrayList<PeerInfo>()
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            out.add(PeerInfo(p.optString("address"), p.optBoolean("connected"), p.optInt("failures")))
        }
        out
    }

    suspend fun addPeer(address: String): Boolean = withContext(Dispatchers.IO) {
        val conn = URL("$base/api/peers").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 4000
        conn.readTimeout = 6000
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(JSONObject().put("address", address).toString().toByteArray()) }
        conn.responseCode in 200..299
    }

    suspend fun removePeer(address: String): Boolean = withContext(Dispatchers.IO) {
        val conn = URL("$base/api/peers").openConnection() as HttpURLConnection
        conn.requestMethod = "DELETE"
        conn.doOutput = true
        conn.connectTimeout = 4000
        conn.readTimeout = 6000
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(JSONObject().put("address", address).toString().toByteArray()) }
        conn.responseCode in 200..299
    }

    /** True when the target is a Becetti (in-mesh) name, not an http(s) URL. */
    private fun isBecettiName(raw: String): Boolean {
        val s = raw.trim()
        if (s.isEmpty() || s.startsWith("http://", true) || s.startsWith("https://", true)) return false
        if (s.startsWith("becetti://", true)) return true
        val host = s.split('/')[0].lowercase()
        val parts = host.split('.')
        if (parts.size == 1) return parts[0].matches(Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"))
        return parts.size == 2 && parts[1] in listOf("becetti", "freeweb", "bns")
    }

    /**
     * Fetch through the mesh. Accepts:
     *   - http(s):// URLs  -> gateway exit (/api/fetch)
     *   - a.becetti / a.freeweb / a.bns -> in-mesh Becetti Web (/api/web)
     *   - a bare label like "welcome" -> welcome.becetti
     */
    suspend fun fetch(url: String): FetchResult = withContext(Dispatchers.IO) {
        val raw = url.trim()
        if (isBecettiName(raw)) return@withContext fetchBecetti(raw)
        val t0 = System.currentTimeMillis()
        try {
            val enc = URLEncoder.encode(raw, "UTF-8")
            val conn = get("/api/fetch?url=$enc", connectTimeoutMs = 5000, readTimeoutMs = 45000)
            val code = conn.responseCode
            val via = conn.getHeaderField("x-becetti-via")
            val ct = conn.contentType ?: "application/octet-stream"
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val bytes = if (stream != null) readAll(stream) else ByteArray(0)
            if (code in 200..299) {
                FetchResult.Ok(code, ct, bytes, via, System.currentTimeMillis() - t0)
            } else {
                val msg = String(bytes)
                val err = try {
                    JSONObject(msg).optString("error", msg)
                } catch (e: Exception) {
                    msg
                }
                FetchResult.Error("HTTP $code: $err")
            }
        } catch (e: Exception) {
            FetchResult.Error(e.message ?: "network error")
        }
    }

    /** Fetch a page from a site hosted inside the mesh: name.becetti/path. */
    private suspend fun fetchBecetti(raw: String): FetchResult {
        val t0 = System.currentTimeMillis()
        try {
            var s = raw.removePrefix("becetti://").removePrefix("BECETTI://")
            val slash = s.indexOf('/')
            var name = (if (slash == -1) s else s.substring(0, slash)).lowercase()
            val path = if (slash == -1) "/" else s.substring(slash)
            if (!name.contains('.')) name += ".becetti"
            val encName = URLEncoder.encode(name, "UTF-8")
            val encPath = URLEncoder.encode(path, "UTF-8")
            val conn = get("/api/web?name=$encName&path=$encPath", connectTimeoutMs = 5000, readTimeoutMs = 45000)
            val code = conn.responseCode
            val host = conn.getHeaderField("x-becetti-host")
            val ct = conn.contentType ?: "application/octet-stream"
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val bytes = if (stream != null) readAll(stream) else ByteArray(0)
            return if (code in 200..299) {
                FetchResult.Ok(code, ct, bytes, host, System.currentTimeMillis() - t0)
            } else {
                val msg = String(bytes)
                val err = try {
                    JSONObject(msg).optString("error", msg)
                } catch (e: Exception) {
                    msg
                }
                FetchResult.Error("HTTP $code: $err")
            }
        } catch (e: Exception) {
            FetchResult.Error(e.message ?: "network error")
        }
    }

    /** Known BNS name records from /api/status. */
    suspend fun names(): List<NameRecord> = withContext(Dispatchers.IO) {
        val conn = get("/api/status")
        val j = JSONObject(conn.inputStream.bufferedReader().readText())
        val arr = j.optJSONArray("names") ?: JSONArray()
        val out = ArrayList<NameRecord>()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            out.add(NameRecord(n.optString("name"), n.optString("nodeId"), n.optString("site")))
        }
        out
    }

    /** Ask the local node to probe every gateway (real round-trips). */
    suspend fun probeGateways(): String = withContext(Dispatchers.IO) {
        val conn = URL("$base/api/gateways/probe").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 4000
        conn.readTimeout = 15000
        val body = conn.inputStream.bufferedReader().use(BufferedReader::readText)
        val j = JSONObject(body)
        val arr = j.optJSONArray("gateways") ?: JSONArray()
        val parts = ArrayList<String>()
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            val name = g.optString("name", g.optString("nodeId").take(8))
            parts.add(if (g.optBoolean("ok")) "$name: ${g.optInt("rttMs")} ms" else "$name: فشل")
        }
        if (parts.isEmpty()) "لا توجد بوابات" else parts.joinToString(" · ")
    }
}
