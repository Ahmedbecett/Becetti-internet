package internet.becetti.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Persisted settings: where the local FUNP daemon API lives.
 *
 * The app talks to a FUNP node over plain HTTP on the loopback interface
 * (`adb forward tcp:46657 tcp:46657`) or to a node on the LAN.
 */
class Settings(context: Context) {
    private val prefs: SharedPreferences =
        context.getSharedPreferences("becetti", Context.MODE_PRIVATE)

    var apiBase: String
        get() = prefs.getString("api_base", DEFAULT_API) ?: DEFAULT_API
        set(value) = prefs.edit().putString("api_base", value.trimEnd('/')).apply()

    companion object {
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
    val operator: String,
    val policyNote: String,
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

/**
 * Synchronous JSON client for the local daemon API. Callers run it off the UI
 * thread (see `Bg.run`). No third-party dependencies: only java.net + org.json
 * (both part of the Android framework).
 */
class BecettiApi(val base: String) {

    private fun open(path: String, connectTimeoutMs: Int = 4000, readTimeoutMs: Int = 30000): HttpURLConnection {
        val url = URL(base + path)
        val conn = url.openConnection() as HttpURLConnection
        conn.connectTimeout = connectTimeoutMs
        conn.readTimeout = readTimeoutMs
        conn.requestMethod = "GET"
        conn.setRequestProperty("Accept", "application/json")
        return conn
    }

    private fun readAll(input: InputStream): ByteArray = input.use { it.readBytes() }

    private fun text(conn: HttpURLConnection): String =
        conn.inputStream.bufferedReader().use(BufferedReader::readText)

    private fun postJson(path: String, body: JSONObject, readTimeoutMs: Int = 15000): JSONObject {
        val conn = URL(base + path).openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 4000
        conn.readTimeout = readTimeoutMs
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        return JSONObject(text(conn))
    }

    fun status(): NodeStatus {
        val j = JSONObject(text(open("/api/status")))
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
        return NodeStatus(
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

    fun links(): List<LinkInfo> {
        val j = JSONObject(text(open("/api/status")))
        val arr = j.optJSONArray("links") ?: JSONArray()
        val out = ArrayList<LinkInfo>()
        for (i in 0 until arr.length()) {
            val l = arr.getJSONObject(i)
            out.add(LinkInfo(l.optString("nodeId"), l.optString("direction"), l.optInt("rttMs"), l.optString("address")))
        }
        return out
    }

    fun gateways(): List<GatewayInfo> {
        val arr = JSONArray(text(open("/api/gateways")))
        val out = ArrayList<GatewayInfo>()
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            val info = g.optJSONObject("info")
            val health = g.optJSONObject("health")
            out.add(
                GatewayInfo(
                    nodeId = g.optString("nodeId"),
                    name = info?.optString("name", "") ?: "",
                    operator = info?.optString("operator", "") ?: "",
                    policyNote = info?.optString("policyNote", "") ?: "",
                    allowedHosts = info?.optString("allowedHostsPattern", "*") ?: "*",
                    cost = if (g.isNull("cost")) null else g.optDouble("cost"),
                    healthy = health?.optBoolean("ok", true) ?: true,
                    load = health?.optInt("load", 0) ?: 0,
                    latencyMs = if (health == null || health.isNull("latencyMs")) null else health.optInt("latencyMs"),
                ),
            )
        }
        return out
    }

    fun peers(): List<PeerInfo> {
        val arr = JSONArray(text(open("/api/peers")))
        val out = ArrayList<PeerInfo>()
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            out.add(PeerInfo(p.optString("address"), p.optBoolean("connected"), p.optInt("failures")))
        }
        return out
    }

    fun addPeer(address: String): Boolean {
        val conn = URL("$base/api/peers").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 4000
        conn.readTimeout = 6000
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(JSONObject().put("address", address).toString().toByteArray()) }
        return conn.responseCode in 200..299
    }

    fun removePeer(address: String): Boolean {
        val conn = URL("$base/api/peers").openConnection() as HttpURLConnection
        conn.requestMethod = "DELETE"
        conn.doOutput = true
        conn.connectTimeout = 4000
        conn.readTimeout = 6000
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(JSONObject().put("address", address).toString().toByteArray()) }
        return conn.responseCode in 200..299
    }

    fun names(): List<NameRecord> {
        val j = JSONObject(text(open("/api/status")))
        val arr = j.optJSONArray("names") ?: JSONArray()
        val out = ArrayList<NameRecord>()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            out.add(NameRecord(n.optString("name"), n.optString("nodeId"), n.optString("site")))
        }
        return out
    }

    /** Probe every gateway (real round-trips) and return one line per gateway. */
    fun probeGateways(): String {
        val j = postJson("/api/gateways/probe", JSONObject())
        val arr = j.optJSONArray("gateways") ?: JSONArray()
        val parts = ArrayList<String>()
        for (i in 0 until arr.length()) {
            val g = arr.getJSONObject(i)
            val name = g.optString("name", g.optString("nodeId").take(8))
            parts.add(if (g.optBoolean("ok")) "$name: ${g.optInt("rttMs")} ms" else "$name: فشل")
        }
        return if (parts.isEmpty()) "لا توجد بوابات" else parts.joinToString(" · ")
    }

    /** Measure one real fetch through a gateway (or the best one). */
    fun testGateway(nodeId: String?, url: String): String {
        val body = JSONObject()
        if (!nodeId.isNullOrEmpty()) body.put("nodeId", nodeId)
        if (url.isNotBlank()) body.put("url", url)
        val j = postJson("/api/gateway/test", body)
        return if (j.optBoolean("ok")) {
            "HTTP ${j.optInt("status")} · ${j.optInt("bytes")} B · ${j.optLong("elapsedMs")} ms"
        } else {
            "فشل: ${j.optString("error", "?")}"
        }
    }

    /** True when the target is a Becetti (in-mesh) name, not a public-internet URL. */
    fun isBecettiName(raw: String): Boolean = BecettiNames.isBecettiName(raw)

    /**
     * Fetch through the mesh:
     *  - http(s):// URLs -> gateway exit (/api/fetch)
     *  - a.becetti / a.freeweb / a.bns / bare label -> Becetti Web (/api/web)
     */
    fun fetch(url: String): FetchResult {
        val raw = url.trim()
        if (isBecettiName(raw)) return fetchBecetti(raw)
        val t0 = System.currentTimeMillis()
        return try {
            val enc = URLEncoder.encode(raw, "UTF-8")
            val conn = open("/api/fetch?url=$enc", connectTimeoutMs = 5000, readTimeoutMs = 45000)
            val code = conn.responseCode
            val via = conn.getHeaderField("x-becetti-via")
            val ct = conn.contentType ?: "application/octet-stream"
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val bytes = if (stream != null) readAll(stream) else ByteArray(0)
            if (code in 200..299) {
                FetchResult.Ok(code, ct, bytes, via, System.currentTimeMillis() - t0)
            } else {
                FetchResult.Error("HTTP $code: ${errorMessage(bytes)}")
            }
        } catch (e: Exception) {
            FetchResult.Error(e.message ?: "network error")
        }
    }

    private fun fetchBecetti(raw: String): FetchResult {
        val t0 = System.currentTimeMillis()
        return try {
            val (name, path) = BecettiNames.parseBecetti(raw)
            val conn = open(
                "/api/web?name=${URLEncoder.encode(name, "UTF-8")}&path=${URLEncoder.encode(path, "UTF-8")}",
                connectTimeoutMs = 5000,
                readTimeoutMs = 45000,
            )
            val code = conn.responseCode
            val host = conn.getHeaderField("x-becetti-host")
            val ct = conn.contentType ?: "application/octet-stream"
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val bytes = if (stream != null) readAll(stream) else ByteArray(0)
            if (code in 200..299) {
                FetchResult.Ok(code, ct, bytes, host, System.currentTimeMillis() - t0)
            } else {
                FetchResult.Error("HTTP $code: ${errorMessage(bytes)}")
            }
        } catch (e: Exception) {
            FetchResult.Error(e.message ?: "network error")
        }
    }

    private fun errorMessage(bytes: ByteArray): String {
        val msg = String(bytes, Charsets.UTF_8)
        return try {
            JSONObject(msg).optString("error", msg)
        } catch (e: Exception) {
            msg
        }
    }
}
