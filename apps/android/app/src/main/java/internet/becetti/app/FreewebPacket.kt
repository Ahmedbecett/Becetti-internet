package internet.becetti.app

/**
 * FUNP mesh packets (mirrors packages/funp-core/src/packet.mjs).
 *
 * A packet is signed twice:
 *   osig — Ed25519 over canonicalJSON(origin core)  : no node can alter the payload
 *   sig  — Ed25519 over canonicalJSON(hop body)     : authenticates the immediate sender
 * Both hashes are SHA-256 of the canonical JSON, and signatures are base64url.
 */

internal object PacketType {
    const val ANNOUNCE = "announce"
    const val ROUTE_REQ = "route_req"
    const val ROUTE_REP = "route_rep"
    const val ROUTE_ERR = "route_err"
    const val REQ = "req"
    const val RES = "res"
    const val NOTIFY = "notify"
    const val BROADCAST = "*"
    const val MAX_HOPS = 16
}

internal object PacketCodec {
    private fun originBody(p: Map<String, Any?>): Map<String, Any?> = linkedMapOf(
        "v" to p["v"], "id" to p["id"], "type" to p["type"], "src" to p["src"],
        "dst" to p["dst"], "ts" to p["ts"], "body" to p["body"]
    )

    private fun hopBody(p: Map<String, Any?>): Map<String, Any?> = linkedMapOf(
        "v" to p["v"], "id" to p["id"], "type" to p["type"], "src" to p["src"],
        "dst" to p["dst"], "ts" to p["ts"], "ttl" to p["ttl"], "route" to p["route"],
        "hops" to p["hops"], "body" to p["body"], "osig" to p["osig"]
    )

    internal fun originDigest(p: Map<String, Any?>): ByteArray =
        sha256(Json.canonical(originBody(p)).toByteArray(Charsets.UTF_8))

    internal fun hopDigest(p: Map<String, Any?>): ByteArray =
        sha256(Json.canonical(hopBody(p)).toByteArray(Charsets.UTF_8))

    fun randomId(bytes: Int = 9): String {
        val b = ByteArray(bytes)
        java.security.SecureRandom().nextBytes(b)
        return B64u.enc(b)
    }

    fun create(
        id: FreewebIdentity,
        type: String,
        src: String,
        dst: String,
        body: Any? = null,
        route: List<String> = emptyList(),
        ttl: Int = 12,
        ts: Long = System.currentTimeMillis(),
        packetId: String? = null
    ): MutableMap<String, Any?> {
        val p = linkedMapOf<String, Any?>(
            "v" to 1,
            "id" to (packetId ?: randomId()),
            "type" to type,
            "src" to src,
            "dst" to dst,
            "ts" to ts,
            "ttl" to ttl,
            "route" to route,
            "hops" to emptyList<String>(),
            "body" to body,
            "osig" to "",
            "sig" to ""
        )
        p["osig"] = B64u.enc(id.sign(originDigest(p)))
        p["sig"] = B64u.enc(id.sign(hopDigest(p)))
        return p
    }

    /** Verify the end-to-end origin signature. Never throws. */
    fun verifyOrigin(p: Map<String, Any?>): Boolean {
        return try {
            val src = p["src"].asStr()
            val osig = p["osig"].asStr()
            if (src.isEmpty() || osig.isEmpty()) return false
            val route = p["route"].asList()
            val hops = p["hops"].asList()
            if (route.size > PacketType.MAX_HOPS || hops.size > PacketType.MAX_HOPS * 2) return false
            ed25519Verify(B64u.dec(src), originDigest(p), B64u.dec(osig))
        } catch (e: Exception) {
            false
        }
    }

    /** Verify the signature of the immediate sender. */
    fun verifySender(p: Map<String, Any?>, senderNodeId: String): Boolean {
        return try {
            val sig = p["sig"].asStr()
            if (sig.isEmpty() || senderNodeId.isEmpty()) return false
            ed25519Verify(B64u.dec(senderNodeId), hopDigest(p), B64u.dec(sig))
        } catch (e: Exception) {
            false
        }
    }

    /** Build the packet as forwarded by `id` to the next hop. */
    fun forward(id: FreewebIdentity, p: Map<String, Any?>, route: List<String>, ttl: Int, recordHop: Boolean = true): MutableMap<String, Any?> {
        val next = LinkedHashMap<String, Any?>()
        next.putAll(p)
        next["ttl"] = ttl
        next["route"] = route
        val hops = p["hops"].asList().map { it.toString() }.toMutableList()
        if (recordHop) hops.add(id.nodeId)
        next["hops"] = hops
        next["sig"] = ""
        next["sig"] = B64u.enc(id.sign(hopDigest(next)))
        return next
    }

    fun packetSize(p: Map<String, Any?>): Int = Json.stringify(p).toByteArray(Charsets.UTF_8).size

    fun validate(p: Map<String, Any?>): String? {
        if (p["v"].asNum() != 1L) return "bad version"
        val id = p["id"].asStr()
        if (id.length < 8 || id.length > 64) return "bad id"
        if (!listOf(PacketType.ANNOUNCE, PacketType.ROUTE_REQ, PacketType.ROUTE_REP, PacketType.ROUTE_ERR,
                PacketType.REQ, PacketType.RES, PacketType.NOTIFY).contains(p["type"].asStr())) return "bad type"
        if (p["src"].asStr().isEmpty() || p["dst"].asStr().isEmpty()) return "bad src/dst"
        val ttl = p["ttl"].asNum()
        if (ttl < 0 || ttl > 64) return "bad ttl"
        val route = p["route"]
        val hops = p["hops"]
        if (route !is List<*> || hops !is List<*>) return "bad route/hops"
        if (route.size > PacketType.MAX_HOPS || hops.size > PacketType.MAX_HOPS * 2) return "path too long"
        if (packetSize(p) > 512 * 1024) return "packet too large"
        return null
    }
}

/**
 * Simple LRU-ish seen cache with timestamps (evicts oldest when over capacity).
 */
internal class SeenCache(private val capacity: Int = 4096) {
    private val map = LinkedHashMap<String, Long>(64, 0.75f, true)

    fun has(key: String): Boolean = map.containsKey(key)

    fun put(key: String, ts: Long = System.currentTimeMillis()) {
        map[key] = ts
        while (map.size > capacity) {
            val it = map.entries.iterator()
            if (it.hasNext()) {
                it.next()
                it.remove()
            } else break
        }
    }

    fun prune(olderThanMs: Long) {
        val cutoff = System.currentTimeMillis() - olderThanMs
        val it = map.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (e.value < cutoff) it.remove()
        }
    }
}

// ---------------------------------------------------------------------------
// Topology (mirrors topology.mjs: link-state announces + Dijkstra)
// ---------------------------------------------------------------------------

internal class TopologyEntry(
    val nodeId: String,
    var seq: Long,
    var neighbors: List<String>,
    var gateway: Boolean,
    var gatewayInfo: Map<String, Any?>?,
    var gwHealth: Map<String, Any?>?,
    var lastSeen: Long
)

internal class Topology(private val selfId: String, private val maxAgeMs: Long = 45000, private val maxEntries: Int = 512) {
    // Guarded by `this`: announces arrive on link reader threads while routes,
    // gateway scores and the UI poll iterate the same maps. Without the lock a
    // concurrent applyAnnounce/prune can throw ConcurrentModificationException
    // inside pathTo()/gatewayNodes() and crash the app.
    val nodes = LinkedHashMap<String, TopologyEntry>()
    val localLinks = LinkedHashMap<String, Double>() // nodeId -> rttMs

    @Synchronized
    fun nodeCount(): Int = nodes.size

    @Synchronized
    fun hasNode(nodeId: String): Boolean = nodes.containsKey(nodeId)

    @Synchronized
    fun setLocalLink(nodeId: String, rttMs: Double) {
        localLinks[nodeId] = maxOf(0.0, rttMs)
    }

    @Synchronized
    fun removeLocalLink(nodeId: String) {
        localLinks.remove(nodeId)
    }

    @Synchronized
    fun applyAnnounce(ann: Map<String, Any?>, now: Long = System.currentTimeMillis()): Boolean {
        val origin = ann["origin"].asStr()
        if (origin.isEmpty() || origin == selfId) return false
        val seq = ann["seq"].asNum()
        if (seq <= 0) return false
        val neighbors = ann["neighbors"].asList().map { it.toString() }.filter { it != origin }.take(256)
        val gateway = ann["gateway"].asBool()
        val gwHealth = if (gateway) ann["gwHealth"] as? Map<String, Any?> else null
        val existing = nodes[origin]
        val info = sanitizeGatewayInfo(ann["gatewayInfo"] as? Map<String, Any?>)
        if (existing != null) {
            if (seq < existing.seq) return false
            if (seq == existing.seq && existing.gateway == gateway) {
                if (gateway && gwHealth != null) existing.gwHealth = gwHealth
                existing.lastSeen = now
                return false
            }
        }
        val entry = TopologyEntry(origin, seq, neighbors, gateway, if (gateway) info else null, gwHealth, now)
        nodes[origin] = entry
        if (nodes.size > maxEntries) {
            val oldest = nodes.entries.minByOrNull { it.value.lastSeen }
            if (oldest != null) nodes.remove(oldest.key)
        }
        return true
    }

    @Synchronized
    fun prune(now: Long = System.currentTimeMillis()): Int {
        val cutoff = now - maxAgeMs
        val it = nodes.entries.iterator()
        var removed = 0
        while (it.hasNext()) {
            if (it.next().value.lastSeen < cutoff) {
                it.remove()
                removed++
            }
        }
        return removed
    }

    /** Dijkstra over the mesh graph. Returns path (first hop first, ending at target) or empty. */
    @Synchronized
    fun pathTo(target: String): List<String> {
        if (target == selfId) return emptyList()
        if (localLinks.containsKey(target)) return listOf(target)
        // Build adjacency: our local links + announced neighbor edges.
        val adj = HashMap<String, MutableList<Pair<String, Double>>>()
        for ((nid, rtt) in localLinks) {
            adj.getOrPut(selfId) { ArrayList() }.add(Pair(nid, 1.0 + rtt / 20.0))
            adj.getOrPut(nid) { ArrayList() }.add(Pair(selfId, 1.0 + rtt / 20.0))
        }
        for (entry in nodes.values) {
            if (entry.neighbors.contains(selfId)) {
                // remote node adjacent to us: edge cost unknown → 1.5
                adj.getOrPut(selfId) { ArrayList() }.add(Pair(entry.nodeId, 1.5))
                adj.getOrPut(entry.nodeId) { ArrayList() }.add(Pair(selfId, 1.5))
            }
            for (n in entry.neighbors) {
                adj.getOrPut(entry.nodeId) { ArrayList() }.add(Pair(n, 1.5))
                adj.getOrPut(n) { ArrayList() }.add(Pair(entry.nodeId, 1.5))
            }
        }
        val dist = HashMap<String, Double>()
        val prev = HashMap<String, String>()
        val visited = HashSet<String>()
        dist[selfId] = 0.0
        while (true) {
            var best: String? = null
            var bestD = Double.MAX_VALUE
            for ((n, d) in dist) {
                if (visited.contains(n)) continue
                if (d < bestD) {
                    bestD = d
                    best = n
                }
            }
            if (best == null) break
            if (best == target) break
            visited.add(best)
            for ((n, w) in adj[best] ?: emptyList()) {
                val nd = bestD + w
                if (nd < (dist[n] ?: Double.MAX_VALUE)) {
                    dist[n] = nd
                    prev[n] = best
                }
            }
        }
        if (!dist.containsKey(target)) return emptyList()
        val path = ArrayList<String>()
        var cur: String? = target
        while (cur != null && cur != selfId) {
            path.add(0, cur)
            cur = prev[cur]
        }
        return if (cur == selfId) path else emptyList()
    }

    @Synchronized
    fun gatewayNodes(): List<GwNode> {
        val out = ArrayList<GwNode>()
        for (entry in nodes.values) {
            if (!entry.gateway) continue
            val path = pathTo(entry.nodeId)
            val cost = if (path.isEmpty()) Double.MAX_VALUE else path.size.toDouble()
            out.add(GwNode(entry.nodeId, entry.gatewayInfo, entry.gwHealth, cost, path.isEmpty()))
        }
        return out.sortedBy { it.cost }
    }

    companion object {
        fun sanitizeGatewayInfo(info: Map<String, Any?>?): Map<String, Any?>? {
            if (info == null) return null
            val out = LinkedHashMap<String, Any?>()
            if (info["name"] is String) out["name"] = (info["name"] as String).take(64)
            if (info["services"] is List<*>) out["services"] = (info["services"] as List<*>).filterIsInstance<String>().take(16)
            if (info["operator"] is String) out["operator"] = (info["operator"] as String).take(64)
            if (info["policyNote"] is String) out["policyNote"] = (info["policyNote"] as String).take(200)
            if (info["allowedHostsPattern"] is String) out["allowedHostsPattern"] = (info["allowedHostsPattern"] as String).take(128)
            if (info["maxBandwidthKbps"] is Number) out["maxBandwidthKbps"] = (info["maxBandwidthKbps"] as Number).toLong()
            return out
        }
    }
}

internal class GwNode(
    val nodeId: String,
    val info: Map<String, Any?>?,
    val gwHealth: Map<String, Any?>?,
    var cost: Double,
    val unreachable: Boolean
)

internal class GwHealth(
    var lastOkAt: Long = 0,
    var failures: Int = 0,
    var latencyMs: Double = 0.0,
    var inflight: Int = 0,
    var lastFailureAt: Long = 0
)

/** Gateway scoring identical to engine.gatewayDescriptions(): cost + penalties. */
internal fun gatewayScore(gw: GwNode, health: GwHealth?, now: Long = System.currentTimeMillis()): Double {
    val healthy = gw.gwHealth?.get("ok") != false
    val announcedLatency = gw.gwHealth?.get("latencyMs")?.asNum() ?: 0L
    val announcedLoad = gw.gwHealth?.get("load")?.asNum() ?: 0L
    var score = gw.cost
    if (!healthy) score += 1000.0
    score += minOf(announcedLatency.toDouble(), 5000.0) / 1000.0
    score += minOf(announcedLoad.toDouble(), 50.0) * 0.05
    if (health != null) {
        score += minOf(health.inflight.toDouble(), 50.0) * 0.2
        score += minOf(health.failures.toDouble(), 10.0) * 0.5
        if (health.failures >= 2 && now - health.lastFailureAt < 15000) score += 50.0
    }
    return score
}
