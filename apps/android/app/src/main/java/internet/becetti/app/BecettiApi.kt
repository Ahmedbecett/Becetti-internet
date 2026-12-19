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
)

data class LinkInfo(val nodeId: String, val direction: String, val rttMs: Int, val address: String)
data class GatewayInfo(val nodeId: String, val name: String, val allowedHosts: String, val cost: Double?)
data class PeerInfo(val address: String, val connected: Boolean, val failures: Int)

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
            out.add(
                GatewayInfo(
                    nodeId = g.optString("nodeId"),
                    name = info?.optString("name", "") ?: "",
                    allowedHosts = info?.optString("allowedHostsPattern", "*") ?: "*",
                    cost = if (g.isNull("cost")) null else g.optDouble("cost"),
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

    /** Fetch a URL through the mesh (via a gateway) as raw bytes. */
    suspend fun fetch(url: String): FetchResult = withContext(Dispatchers.IO) {
        val t0 = System.currentTimeMillis()
        try {
            val enc = URLEncoder.encode(url, "UTF-8")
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
}
