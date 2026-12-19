package internet.becetti.app

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * A full FUNP mesh node in Kotlin — the FREEWEB engine that runs *inside the
 * phone*. It speaks the real Node.js protocol (Noise XX links, signed
 * announcements, source-routed packets, gateway.dns and CONNECT-style tunnels)
 * so a phone can join a real mesh as a station client or as a relay/gateway.
 *
 * Mirrors packages/funp-core/src/engine.mjs + link.mjs. Deliberately small
 * subset: link management, ANNOUNCE flooding, topology path computation,
 * on-demand ROUTE_REQ, REQ/RES with gateway selection, NOTIFY and tunnels.
 */
internal class FreewebLink(
    val socket: FreewebTransport,
    val initiator: Boolean,
    val identity: FreewebIdentity,
    var peerNodeId: String? = null,
    var expectedNodeId: String? = null
) {
    @Volatile var ready: Boolean = false
    private var hs = NoiseHandshake(initiator, identity.x25519)
    private var tx: CipherState? = null
    private var rx: CipherState? = null
    private val decoder = FrameCodec.Decoder()

    /**
     * Serialises encrypt+send (and decrypt+decode) on this link.
     *
     * Noise uses a single monotonic nonce per direction: if two threads call
     * `tx.encryptWithAd` concurrently they take the SAME nonce, the peer's
     * AEAD check fails and the link is torn down ("aead authentication
     * failed" / decrypt error). Announces, REQ/RES, PONGs and tunnel NOTIFYs
     * are all sent from different threads, so encryption and the socket write
     * must happen under one lock (reentrant, so a PONG sent from the reader
     * thread never deadlocks). Receive has its own lock: a blocked writer on a
     * full TCP send buffer must never stop us from reading (and acking).
     */
    private val txLock = Any()
    private val rxLock = Any()
    var bytesIn = 0L
    var bytesOut = 0L
    var lastSeen = System.currentTimeMillis()
    var rttMs = 0.0

    fun onOpen() {
        if (initiator) {
            val m1 = hs.writeMessage(Json.stringify(makeBinding(identity)).toByteArray(Charsets.UTF_8))
            rawSend(m1)
        }
    }

    fun rawSend(buf: ByteArray): Boolean {
        val ok = socket.send(buf)
        if (ok) bytesOut += buf.size
        return ok
    }

    /** Feed one encrypted transport message; returns (frames, handshakeDone). */
    fun onMessage(buf: ByteArray, onPeer: (String, ByteArray) -> Unit): Boolean {
        bytesIn += buf.size
        lastSeen = System.currentTimeMillis()
        return try {
            if (!ready) handleHandshake(buf) else {
                val frames = synchronized(rxLock) {
                    val plain = rx!!.decryptWithAd(buf)
                    decoder.push(plain)
                }
                for (frame in frames) {
                    when (frame.type) {
                        FrameCodec.TYPE_DATA -> onPeer(peerNodeId ?: "", frame.payload)
                        FrameCodec.TYPE_PING -> sendFrame(FrameCodec.TYPE_PONG, frame.payload)
                        FrameCodec.TYPE_PONG -> rttMs = 0.0
                        FrameCodec.TYPE_CLOSE -> {
                            socket.close()
                            return false
                        }
                        // TOPO: link-local topology exchange; not used by this node yet.
                    }
                }
                true
            }
        } catch (e: Throwable) {
            false
        }
    }

    private fun handleHandshake(buf: ByteArray): Boolean {
        if (initiator) {
            val payload = hs.readMessage(buf)
            val binding = Json.parse(String(payload, Charsets.UTF_8)).asObj()
            val v = verifyBinding(binding, hs.getRemoteStatic() ?: ByteArray(0), expectedNodeId)
            if (!v.first) return false
            peerNodeId = v.second
            val m3 = hs.writeMessage(Json.stringify(makeBinding(identity)).toByteArray(Charsets.UTF_8))
            rawSend(m3)
            finish()
        } else {
            val before = hs.msgIndex
            val payload = hs.readMessage(buf)
            if (before == 0) {
                val m2 = hs.writeMessage(Json.stringify(makeBinding(identity)).toByteArray(Charsets.UTF_8))
                rawSend(m2)
            } else if (before == 2) {
                val binding = Json.parse(String(payload, Charsets.UTF_8)).asObj()
                val v = verifyBinding(binding, hs.getRemoteStatic() ?: ByteArray(0), expectedNodeId)
                if (!v.first) return false
                peerNodeId = v.second
                finish()
            } else return false
        }
        return true
    }

    private fun finish() {
        val t = hs.split()
        tx = t.tx
        rx = t.rx
        ready = true
    }

    fun sendFrame(type: Int, payload: ByteArray): Boolean {
        if (!ready) return false
        synchronized(txLock) {
            // Re-check inside the lock: the link may have closed while waiting.
            if (!ready) return false
            val frame = FrameCodec.encodeFrame(type, payload)
            val ct = tx!!.encryptWithAd(frame)
            return rawSend(ct)
        }
    }

    fun sendPacket(p: Map<String, Any?>): Boolean {
        val json = Json.stringify(p).toByteArray(Charsets.UTF_8)
        return sendFrame(FrameCodec.TYPE_DATA, json)
    }

    fun close() {
        try {
            sendFrame(FrameCodec.TYPE_CLOSE, Json.stringify(mapOf("reason" to "bye")).toByteArray())
        } catch (e: Throwable) {
        }
        socket.close()
    }
}

internal class PendingRequest(
    val id: String,
    val dst: String,
    val service: String,
    val onOk: (Any?) -> Unit,
    val onErr: (String) -> Unit,
    var chunks: Array<String?>? = null,
    var chunksReceived: Int = 0,
    var timer: java.util.TimerTask? = null,
    var retriesLeft: Int = 1,
    var triedPath: List<String>? = null
)

internal class FreewebNode(
    val identity: FreewebIdentity,
    var name: String = "phone",
    val profile: String = PROFILE_NORMAL
) {
    @Volatile var started = false

    // ---- timers, stretched for satellite links (see docs/satellite.md) ----
    /** Default REQ timeout. GEO: 600 ms RTT + TLS handshake needs a long budget. */
    val requestTimeoutMs: Long = when (profile) { PROFILE_GEO -> 45_000L; PROFILE_LEO -> 25_000L; else -> 10_000L }
    /** On-demand route discovery wait. */
    val routeDiscoverTimeoutMs: Long = when (profile) { PROFILE_GEO -> 15_000L; PROFILE_LEO -> 6_000L; else -> 4_000L }
    /** Route cache lifetime. */
    val routeTtlMs: Long = when (profile) { PROFILE_GEO -> 180_000L; PROFILE_LEO -> 90_000L; else -> 60_000L }
    /** Announce interval (metered satellite links flood less often). */
    val announceIntervalMs: Long = when (profile) { PROFILE_GEO -> 30L; PROFILE_LEO -> 15L; else -> 10L }
    /** Default tunnel-open timeout. */
    val tunnelTimeoutMs: Long = when (profile) { PROFILE_GEO -> 40_000L; PROFILE_LEO -> 20_000L; else -> 12_000L }
    /** DNS lookup timeout. */
    val dnsTimeoutMs: Long = when (profile) { PROFILE_GEO -> 20_000L; PROFILE_LEO -> 10_000L; else -> 5_000L }
    private val scheduler: ScheduledExecutorService = Executors.newScheduledThreadPool(4) { r ->
        val t = Thread(r, "freeweb-node")
        t.isDaemon = true
        t
    }
    val links = ConcurrentHashMap<String, FreewebLink>()
    val topology = Topology(identity.nodeId)
    private val seen = SeenCache()
    private val seenAnnounce = SeenCache()
    private val seenRouteReq = SeenCache()
    private val routes = ConcurrentHashMap<String, CachedRoute>()
    private val pending = ConcurrentHashMap<String, PendingRequest>()
    private val pendingDiscover = ConcurrentHashMap<String, PendingDiscover>()
    val requestHandlers = ConcurrentHashMap<String, (Map<String, Any?>, String, (Any?) -> Unit, (String) -> Unit) -> Unit>()
    private val notifyHandlers = ConcurrentHashMap<String, MutableList<(Map<String, Any?>) -> Unit>>()
    internal val tunnelHandlers = ConcurrentHashMap<String, (Map<String, Any?>) -> Unit>()
    private val gwHealth = ConcurrentHashMap<String, GwHealth>()
    /** BNS name records learned from 'bns.name' NOTIFY packets (name -> record). */
    val nameRecords = ConcurrentHashMap<String, Map<String, Any?>>()

    private val announceSeq = java.util.concurrent.atomic.AtomicLong(0)
    private val floodGate = ConcurrentHashMap<String, ConcurrentHashMap<String, Long>>()
    @Volatile var gatewayDescriptor: Map<String, Any?>? = null // non-null => this node is a gateway
    var onEvent: ((String, Any?) -> Unit)? = null

    private class CachedRoute(val path: List<String>, val expiresAt: Long)
    private class PendingDiscover(val target: String, val onFound: (List<String>?) -> Unit, var timer: java.util.TimerTask? = null, var done: Boolean = false)

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    fun start() {
        if (started) return
        started = true
        scheduler.scheduleWithFixedDelay({ runCatching { pruneTick() } }, 5, 5, TimeUnit.SECONDS)
        scheduler.scheduleWithFixedDelay({ runCatching { originateAnnounce() } }, 1, announceIntervalMs, TimeUnit.SECONDS)
    }

    fun stop() {
        started = false
        for (l in links.values) runCatching { l.close() }
        links.clear()
        scheduler.shutdownNow()
    }

    private fun pruneTick() {
        topology.prune()
        val now = System.currentTimeMillis()
        routes.entries.removeIf { it.value.expiresAt < now }
        seen.prune(120_000)
        seenAnnounce.prune(120_000)
        seenRouteReq.prune(120_000)
    }

    // -----------------------------------------------------------------------
    // Links
    // -----------------------------------------------------------------------

    /**
     * Dial a station/peer at host:port.
     * `kind` = "ws" (ordinary stations/relays) or "line" (satellite hub's
     * length-prefixed line port — satellite modems / VSAT bridges).
     */
    fun dial(host: String, port: Int, kind: String = FunpTransportKind.WS, onReady: ((String) -> Unit)? = null, onError: ((Throwable) -> Unit)? = null) {
        Thread({
            try {
                val ws: FreewebTransport = if (kind == FunpTransportKind.LINE) LineTransport.connect(host, port) else MiniWebSocket.connect(host, port)
                val link = FreewebLink(ws, true, identity)
                ws.setListener(object : FreewebTransport.Listener {
                    override fun onOpen() {
                        link.onOpen()
                    }

                    override fun onMessage(data: ByteArray) {
                        if (link.onMessage(data) { _, payload -> onLinkData(link, payload) } && link.ready) {
                            if (links.putIfAbsent(link.peerNodeId!!, link) == null) {
                                onLinkReady(link)
                                onReady?.invoke(link.peerNodeId!!)
                            }
                        }
                    }

                    override fun onClosed(code: Int, reason: String) {
                        onLinkClosed(link)
                    }

                    override fun onError(err: Throwable) {
                        onError?.invoke(err)
                    }
                })
                ws.start()
            } catch (e: Throwable) {
                onError?.invoke(e)
            }
        }, "freeweb-dial").start()
    }

    private fun onLinkReady(link: FreewebLink) {
        val pid = link.peerNodeId ?: return
        topology.setLocalLink(pid, link.rttMs)
        // Send our announce directly so the new neighbour learns us immediately.
        sendAnnounceDirect(link)
        // Discover gateways in the mesh.
        scheduler.schedule({ runCatching { originateAnnounce() } }, 150, TimeUnit.MILLISECONDS)
        onEvent?.invoke("link_up", pid)
    }

    private fun onLinkClosed(link: FreewebLink) {
        val pid = link.peerNodeId ?: return
        if (links.remove(pid, link)) {
            topology.removeLocalLink(pid)
            onEvent?.invoke("link_down", pid)
        }
    }

    private fun onLinkData(link: FreewebLink, payload: ByteArray) {
        val packet = try {
            Json.parse(String(payload, Charsets.UTF_8)).asObj()
        } catch (e: Exception) {
            dbgInc("jsonfail")
            return
        }

        val sender = link.peerNodeId ?: return
        handlePacket(packet, sender, link)
    }

    // -----------------------------------------------------------------------
    // Announcements
    // -----------------------------------------------------------------------

    private fun announceBody(): MutableMap<String, Any?> {
        val seqNow = announceSeq.incrementAndGet()
        val gw = gatewayDescriptor
        return linkedMapOf(
            "origin" to identity.nodeId,
            "seq" to seqNow,
            "neighbors" to links.keys.toList(),
            "gateway" to (gw != null),
            "gatewayInfo" to gw?.get("info"),
            "gwHealth" to if (gw != null) gw["health"] else null,
            "ts" to System.currentTimeMillis(),
            "hops" to 0,
            "protocol" to 1,
            "name" to name
        )
    }

    private fun originateAnnounce() {
        val body = announceBody()
        body["flood"] = "f" + PacketCodec.randomId(12)
        val packet = PacketCodec.create(identity, PacketType.ANNOUNCE, identity.nodeId, PacketType.BROADCAST, body, emptyList(), 8)
        seen.put(packet["id"].asStr())
        seenAnnounce.put("${identity.nodeId}:${body["seq"]}")
        flood(packet, null, packet["ttl"].asNum().toInt())
    }

    private fun sendAnnounceDirect(link: FreewebLink) {
        val body = announceBody()
        body["flood"] = "f" + PacketCodec.randomId(12)
        val packet = PacketCodec.create(identity, PacketType.ANNOUNCE, identity.nodeId, PacketType.BROADCAST, body, emptyList(), 8)
        seenAnnounce.put("${identity.nodeId}:${body["seq"]}")
        link.sendPacket(packet)
    }

    private fun floodAllowed(origin: String, floodId: String): Boolean {
        val now = System.currentTimeMillis()
        val windowMs = 20_000L
        val entries = floodGate.computeIfAbsent(origin) { ConcurrentHashMap() }
        val last = entries[floodId]
        if (last != null && now - last < windowMs) return false
        entries[floodId] = now
        if (entries.size > 16) {
            val it = entries.keys.iterator()
            if (it.hasNext()) {
                it.next()
                it.remove()
            }
        }
        return true
    }

    private fun flood(packet: Map<String, Any?>, exceptLink: FreewebLink?, ttl: Int) {
        var forwarded: MutableMap<String, Any?>? = null
        for (l in links.values) {
            if (l === exceptLink || !l.ready) continue
            if (forwarded == null) forwarded = PacketCodec.forward(identity, packet, emptyList(), ttl, true)
            l.sendPacket(forwarded!!)
        }
    }

    // -----------------------------------------------------------------------
    // Packet handling (mirrors engine._onPacket)
    // -----------------------------------------------------------------------

    var dbg = java.util.concurrent.ConcurrentHashMap<String, Int>()
    private fun dbgInc(k: String) { dbg[k] = (dbg[k] ?: 0) + 1 }

    private fun handlePacket(packet: Map<String, Any?>, senderNodeId: String, link: FreewebLink) {
        dbgInc("rx")
        val v = PacketCodec.validate(packet)
        if (v != null) {
            dbgInc("invalid:" + v)
            return
        }
        if (!PacketCodec.verifyOrigin(packet)) { dbgInc("badOrigin:" + packet["type"].asStr()); return }
        if (!PacketCodec.verifySender(packet, senderNodeId)) { dbgInc("badSender:" + packet["type"].asStr()); return }
        dbgInc("ok:" + packet["type"].asStr())
        val dst = packet["dst"].asStr()
        val isBroadcast = dst == PacketType.BROADCAST

        if (isBroadcast) {
            val src = packet["src"].asStr()
            val type = packet["type"].asStr()
            val body = packet["body"].asObj()
            if (type == PacketType.ANNOUNCE) {
                if (src == identity.nodeId) return
                val key = "$src:${body["seq"].asNum()}"
                if (seenAnnounce.has(key)) return
                seenAnnounce.put(key)
                val changed = topology.applyAnnounce(body)
                if (changed) onEvent?.invoke("route_change", src)
                val floodId = body["flood"].asStr().ifEmpty { packet["id"].asStr() }
                if (packet["ttl"].asNum() > 1 && floodAllowed(src, floodId)) {
                    flood(packet, link, packet["ttl"].asNum().toInt() - 1)
                }
                return
            }
            if (type == PacketType.ROUTE_REQ) {
                handleRouteReq(packet, link)
                return
            }
            if (type == PacketType.ROUTE_ERR) {
                handleRouteErr(packet)
                return
            }
            if (type == PacketType.NOTIFY) {
                dispatchNotify(packet, true)
                if (packet["ttl"].asNum() > 1 && floodAllowed(src, packet["id"].asStr())) {
                    flood(packet, link, packet["ttl"].asNum().toInt() - 1)
                }
                return
            }
            if (packet["ttl"].asNum() > 1) flood(packet, link, packet["ttl"].asNum().toInt() - 1)
            return
        }

        // ---- unicast ----
        if (seen.has(packet["id"].asStr())) return
        seen.put(packet["id"].asStr())

        var route = packet["route"].asList().map { it.toString() }
        var arrived = dst == identity.nodeId && route.isEmpty()
        if (route.isNotEmpty()) {
            if (route[0] != identity.nodeId) return
            route = route.drop(1)
            arrived = route.isEmpty() && dst == identity.nodeId
        }
        if (arrived) {
            deliverLocal(packet, senderNodeId)
            return
        }
        if (route.isEmpty()) {
            sendRouteError(packet, "no_route", null)
            return
        }
        if (packet["ttl"].asNum() <= 1) return
        val nextHop = route[0]
        val rec = links[nextHop]
        if (rec == null || !rec.ready) {
            sendRouteError(packet, "link_down", nextHop)
            return
        }
        val fwd = PacketCodec.forward(identity, packet, route, packet["ttl"].asNum().toInt() - 1, true)
        rec.sendPacket(fwd)
    }

    private fun deliverLocal(packet: Map<String, Any?>, senderNodeId: String) {
        when (packet["type"].asStr()) {
            PacketType.REQ -> handleRequest(packet)
            PacketType.RES -> handleResponse(packet)
            PacketType.ROUTE_REP -> handleRouteRep(packet)
            PacketType.ROUTE_ERR -> handleRouteErr(packet)
            PacketType.NOTIFY -> dispatchNotify(packet, false)
            PacketType.ANNOUNCE -> {
                val body = packet["body"].asObj()
                val key = "${packet["src"].asStr()}:${body["seq"].asNum()}"
                if (!seenAnnounce.has(key)) {
                    seenAnnounce.put(key)
                    topology.applyAnnounce(body)
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Route discovery
    // -----------------------------------------------------------------------

    private fun discoverRoute(target: String, timeoutMs: Long, onFound: (List<String>?) -> Unit) {
        val packet = PacketCodec.create(
            identity, PacketType.ROUTE_REQ, identity.nodeId, PacketType.BROADCAST,
            linkedMapOf("target" to target), emptyList(), 8
        )
        val reqId = packet["id"].asStr()
        seen.put(reqId)
        val entry = PendingDiscover(target, onFound)
        pendingDiscover[reqId] = entry
        val task = object : java.util.TimerTask() {
            override fun run() {
                if (entry.done) return
                entry.done = true
                pendingDiscover.remove(reqId)
                onFound(null)
            }
        }
        entry.timer = task
        scheduler.schedule(task, timeoutMs, TimeUnit.MILLISECONDS)
        flood(packet, null, packet["ttl"].asNum().toInt())
    }

    private fun handleRouteReq(packet: Map<String, Any?>, link: FreewebLink?) {
        val body = packet["body"].asObj()
        val target = body["target"].asStr()
        if (target.isEmpty()) return
        val reqKey = "${packet["src"].asStr()}:${packet["id"].asStr()}"
        if (!seenRouteReq.has(reqKey)) {
            seenRouteReq.put(reqKey)
            val hops = packet["hops"].asList().map { it.toString() }
            if (target == identity.nodeId) {
                sendRouteRep(packet, hops, listOf(identity.nodeId))
                return
            }
            val known = topology.pathTo(target)
            if (known.isNotEmpty()) sendRouteRep(packet, hops, listOf(identity.nodeId) + known)
        }
        if (packet["ttl"].asNum() > 1 && floodAllowed(packet["src"].asStr(), packet["id"].asStr())) {
            flood(packet, link, packet["ttl"].asNum().toInt() - 1)
        }
    }

    private fun sendRouteRep(reqPacket: Map<String, Any?>, pathFromOrigin: List<String>, pathFromResponder: List<String>) {
        val replyRoute = pathFromOrigin.reversed()
        val fullPath = if (pathFromOrigin.isNotEmpty()) pathFromOrigin + pathFromResponder else pathFromResponder
        val rep = PacketCodec.create(
            identity, PacketType.ROUTE_REP, identity.nodeId, reqPacket["src"].asStr(),
            linkedMapOf("re" to reqPacket["id"], "target" to reqPacket["body"].asObj()["target"], "path" to fullPath),
            replyRoute, replyRoute.size + 2
        )
        if (replyRoute.isEmpty()) {
            val direct = links[reqPacket["src"].asStr()] ?: return
            val signed = PacketCodec.forward(identity, rep, emptyList(), rep["ttl"].asNum().toInt(), false)
            direct.sendPacket(signed)
            return
        }
        val rec = links[replyRoute[0]] ?: return
        val fwd = PacketCodec.forward(identity, rep, replyRoute, replyRoute.size + 1, false)
        rec.sendPacket(fwd)
    }

    private fun handleRouteRep(packet: Map<String, Any?>) {
        val body = packet["body"].asObj()
        var found = body["path"].asList().map { it.toString() }
        if (found.size < 2) return
        val target = body["target"].asStr().ifEmpty { found.last() }
        if (found.last() != target) return
        if (found[0] != identity.nodeId) return
        if (!found.contains(packet["src"].asStr())) return
        val routePath = found.drop(1).filterIndexed { i, x -> i == 0 || x != found.drop(1)[i - 1] }
        if (routePath.isEmpty() || routePath.last() != target) return
        installRoute(target, routePath, "discovered")
        val key = "disc:${body["re"].asStr()}"
        val pendingReq = pending[key]
        if (pendingReq != null) {
            pending.remove(key)
            pendingReq.onOk?.invoke(null)
        }
        // Pending discovers are keyed by packet id of the ROUTE_REQ.
        val re = body["re"].asStr()
        val pd = pendingDiscover[re]
        if (pd != null && !pd.done) {
            pd.done = true
            pd.timer?.cancel()
            pendingDiscover.remove(re)
            pd.onFound(routePath)
        }
        onEvent?.invoke("route_change", target)
    }

    private fun installRoute(dst: String, path: List<String>, via: String) {
        if (path.isEmpty() || path.last() != dst) return
        val clean = path.filterIndexed { i, x -> i == 0 || x != path[i - 1] }
        routes[dst] = CachedRoute(clean, System.currentTimeMillis() + routeTtlMs)
    }

    private fun pathUsable(path: List<String>): Boolean {
        if (path.isEmpty()) return false
        if (!links.containsKey(path[0])) return false
        for (i in 1 until path.size - 1) {
            if (!topology.hasNode(path[i]) && !links.containsKey(path[i])) return false
        }
        return true
    }

    private fun resolveRoute(dst: String, onPath: (List<String>) -> Unit, onFail: (String) -> Unit) {
        if (dst == identity.nodeId) return onPath(emptyList())
        val direct = links[dst]
        if (direct != null && direct.ready) return onPath(listOf(dst))
        val cached = routes[dst]
        if (cached != null && cached.expiresAt > System.currentTimeMillis() && pathUsable(cached.path)) {
            return onPath(cached.path)
        }
        val topo = topology.pathTo(dst)
        if (topo.isNotEmpty()) {
            installRoute(dst, topo, "topo")
            return onPath(topo)
        }
        routes.remove(dst)
        discoverRoute(dst, routeDiscoverTimeoutMs) { found ->
            if (found != null && found.isNotEmpty()) onPath(found) else onFail("no route to ${dst.take(12)}")
        }
    }

    private fun sendAlong(path: List<String>, packet: Map<String, Any?>): Boolean {
        val firstHop = path[0]
        val rec = links[firstHop] ?: return false
        if (!rec.ready) return false
        val signed = PacketCodec.forward(identity, packet, path, packet["ttl"].asNum().toInt(), true)
        return rec.sendPacket(signed)
    }

    private fun sendRouteError(packet: Map<String, Any?>, reason: String, failedHop: String?) {
        val type = packet["type"].asStr()
        if (type == PacketType.ROUTE_ERR || type == PacketType.ROUTE_REP) return
        val src = packet["src"].asStr()
        val path = if (links.containsKey(src)) listOf(src) else topology.pathTo(src)
        if (path.isEmpty()) return
        val err = PacketCodec.create(
            identity, PacketType.ROUTE_ERR, identity.nodeId, src,
            linkedMapOf("ref" to packet["id"], "reason" to reason, "failedHop" to failedHop, "originalSrc" to src),
            path, path.size + 2
        )
        sendAlong(path, err)
    }

    private fun handleRouteErr(packet: Map<String, Any?>) {
        val body = packet["body"].asObj()
        val ref = body["ref"].asStr()
        if (ref.isEmpty()) return
        val p = pending[ref] ?: return
        pending.remove(ref)
        p.timer?.cancel()
        p.onErr("route error: ${body["reason"].asStr().ifEmpty { "route failed" }}")
    }

    // -----------------------------------------------------------------------
    // REQ / RES
    // -----------------------------------------------------------------------

    fun request(dst: String, service: String, payload: Any?, timeoutMs: Long = requestTimeoutMs, onOk: (Any?) -> Unit, onErr: (String) -> Unit) {
        val reqId = PacketCodec.randomId()
        val entry = PendingRequest(reqId, dst, service, onOk, onErr)
        val task = object : java.util.TimerTask() {
            override fun run() {
                if (pending.remove(reqId) != null) onErr("request $service to ${dst.take(8)} timed out")
            }
        }
        entry.timer = task
        pending[reqId] = entry
        scheduler.schedule(task, timeoutMs, TimeUnit.MILLISECONDS)
        resolveRoute(dst, { path ->
            if (path.isEmpty()) {
                pending.remove(reqId)
                task.cancel()
                onErr("destination is self")
                return@resolveRoute
            }
            val packet = PacketCodec.create(
                identity, PacketType.REQ, identity.nodeId, dst,
                linkedMapOf("service" to service, "payload" to payload),
                path, maxOf(12, path.size + 2), packetId = reqId
            )
            if (!sendAlong(path, packet)) {
                pending.remove(reqId)
                task.cancel()
                onErr("no link to first hop")
            }
        }, { err ->
            pending.remove(reqId)
            task.cancel()
            onErr(err)
        })
    }

    private fun handleRequest(packet: Map<String, Any?>) {
        val body = packet["body"].asObj()
        val service = body["service"].asStr()
        val payload = body["payload"]
        val from = packet["src"].asStr()
        val reqId = packet["id"].asStr()
        val hops = packet["hops"].asList().map { it.toString() }
        val reversePath = hops.reversed()

        fun sendResponse(ok: Boolean, payloadOut: Any?, error: String? = null) {
            val json = Json.stringify(payloadOut)
            val bodies: List<Map<String, Any?>> = if (json.length <= 128 * 1024) {
                listOf(linkedMapOf("ok" to ok, "payload" to payloadOut, "error" to error))
            } else {
                val chunkChars = 128 * 1024
                val total = (json.length + chunkChars - 1) / chunkChars
                (0 until total).map { i ->
                    linkedMapOf<String, Any?>(
                        "ok" to ok, "chunk" to i, "total" to total,
                        "part" to json.substring(i * chunkChars, minOf(json.length, (i + 1) * chunkChars)),
                        "error" to error
                    )
                }
            }
            for (b in bodies) {
                val bodyWithRe = LinkedHashMap<String, Any?>()
                bodyWithRe["re"] = reqId
                bodyWithRe.putAll(b)
                val rep = PacketCodec.create(
                    identity, PacketType.RES, identity.nodeId, from, bodyWithRe,
                    reversePath, reversePath.size + 3
                )
                if (reversePath.isEmpty()) {
                    deliverLocal(rep, identity.nodeId)
                } else {
                    val rec = links[reversePath[0]]
                    if (rec != null && rec.ready) {
                        val signed = PacketCodec.forward(identity, rep, reversePath, reversePath.size + 3, false)
                        rec.sendPacket(signed)
                    }
                }
            }
        }

        if (service == "ping") {
            sendResponse(true, mapOf("pong" to true, "nodeId" to identity.nodeId, "name" to name, "time" to System.currentTimeMillis(), "echo" to payload))
            return
        }
        if (service == "names.list") {
            sendResponse(true, mapOf("records" to nameRecords.values.toList()))
            return
        }
        if (service == "identify") {
            sendResponse(
                true, linkedMapOf(
                    "nodeId" to identity.nodeId, "name" to name, "protocol" to 1,
                    "gateway" to (gatewayDescriptor != null),
                    "gatewayInfo" to gatewayDescriptor?.get("info"),
                    "neighbors" to links.keys.toList()
                )
            )
            return
        }
        val handler = requestHandlers[service]
        if (handler == null) {
            sendResponse(false, null, "unknown service: $service")
            return
        }
        Thread({
            try {
                handler(mapOf("from" to from, "service" to service, "payload" to payload), from, { out -> sendResponse(true, out) }, { err -> sendResponse(false, null, err) })
            } catch (e: Throwable) {
                sendResponse(false, null, e.message ?: "handler error")
            }
        }, "freeweb-req").start()
    }

    private fun handleResponse(packet: Map<String, Any?>) {
        val body = packet["body"].asObj()
        val re = body["re"].asStr()
        if (re.isEmpty()) return
        val p = pending[re] ?: return
        val total = body["total"]?.asNum() ?: 0L
        if (total > 1) {
            if (total > 128) {
                pending.remove(re)
                p.timer?.cancel()
                p.onErr("chunked response too large")
                return
            }
            if (p.chunks == null) p.chunks = arrayOfNulls(total.toInt())
            val idx = body["chunk"].asNum().toInt()
            if (idx < 0 || idx >= p.chunks!!.size) return
            val part = body["part"].asStr()
            p.chunks!![idx] = part
            p.chunksReceived++
            if (p.chunksReceived < total) return
            pending.remove(re)
            p.timer?.cancel()
            if (body["ok"] != true) {
                p.onErr(body["error"].asStr().ifEmpty { "remote error" })
                return
            }
            try {
                p.onOk(Json.parse(p.chunks!!.joinToString("")))
            } catch (e: Exception) {
                p.onErr("malformed chunked response: ${e.message}")
            }
            return
        }
        pending.remove(re)
        p.timer?.cancel()
        if (body["ok"] == true) p.onOk(body["payload"]) else p.onErr(body["error"].asStr().ifEmpty { "remote error" })
    }

    // -----------------------------------------------------------------------
    // NOTIFY + tunnels
    // -----------------------------------------------------------------------

    fun notify(dst: String, topic: String, payload: Any?, onDone: ((Boolean) -> Unit)? = null) {
        if (dst == PacketType.BROADCAST) {
            val packet = PacketCodec.create(
                identity, PacketType.NOTIFY, identity.nodeId, PacketType.BROADCAST,
                linkedMapOf("topic" to topic, "payload" to payload), emptyList(), 12
            )
            seen.put(packet["id"].asStr())
            flood(packet, null, 12)
            onDone?.invoke(true)
            return
        }
        resolveRoute(dst, { path ->
            if (path.isEmpty()) {
                onDone?.invoke(false)
                return@resolveRoute
            }
            val packet = PacketCodec.create(
                identity, PacketType.NOTIFY, identity.nodeId, dst,
                linkedMapOf("topic" to topic, "payload" to payload), path, maxOf(12, path.size + 2)
            )
            onDone?.invoke(sendAlong(path, packet))
        }, { onDone?.invoke(false) })
    }

    private fun dispatchNotify(packet: Map<String, Any?>, broadcast: Boolean) {
        val body = packet["body"].asObj()
        val topic = body["topic"].asStr()
        val payload = body["payload"]
        if (topic == "bns.name" && payload is Map<*, *>) {
            val rec = payload.asObj()
            // The packet's origin must be the record's owner (same rule as engine.mjs).
            if (rec["nodeId"] == packet["src"]) {
                val name = rec["name"].asStr().lowercase()
                if (name.isNotEmpty()) {
                    val existing = nameRecords[name]
                    if (existing == null || rec["seq"].asNum() >= existing["seq"].asNum()) nameRecords[name] = rec
                }
            }
        }
        if (topic == "tunnel" && payload is Map<*, *>) {
            val msg = payload.asObj()
            val id = msg["id"].asStr()
            tunnelHandlers[id]?.invoke(msg)
        }
        val list = notifyHandlers[topic]
        if (list != null) {
            val ctx = mapOf("from" to packet["src"].asStr(), "topic" to topic, "payload" to payload, "broadcast" to broadcast)
            for (fn in list.toList()) runCatching { fn(ctx) }
        }
    }

    fun onNotify(topic: String, handler: (Map<String, Any?>) -> Unit) {
        notifyHandlers.computeIfAbsent(topic) { ArrayList() }.add(handler)
    }

    // -----------------------------------------------------------------------
    // Gateways
    // -----------------------------------------------------------------------

    fun gateways(): List<GwNode> = topology.gatewayNodes()

    fun gatewayDescriptions(): List<GwNode> {
        return gateways().filter { !it.unreachable }.sortedWith(compareBy({ gatewayScore(it, gwHealth[it.nodeId]) }, { it.nodeId }))
    }

    fun gwHealthMap(): Map<String, GwHealth> = gwHealth

    /** Open a CONNECT-style TCP tunnel to host:port via the best gateway. */
    fun openTunnel(host: String, port: Int, opts: TunnelOpts = TunnelOpts(timeoutMs = tunnelTimeoutMs), onOpen: (FreewebTunnel) -> Unit, onErr: (String) -> Unit) {
        val candidates = if (opts.gatewayNodeId != null) listOf(opts.gatewayNodeId) else gatewayDescriptions().map { it.nodeId }
        if (candidates.isEmpty()) return onErr("no gateway available in the mesh")
        val errors = ArrayList<String>()
        val tried = HashSet<String>()

        fun tryNext(index: Int) {
            if (index >= candidates.size || index >= 8) {
                onErr("tunnel failed: ${errors.joinToString("; ")}")
                return
            }
            val gw = candidates[index]
            if (!tried.add(gw)) return tryNext(index + 1)
            val h = gwHealth.getOrPut(gw) { GwHealth() }
            h.inflight++
            request(gw, "gateway.tunnel.open", linkedMapOf("host" to host, "port" to port), opts.timeoutMs,
                onOk = { res ->
                    h.inflight = maxOf(0, h.inflight - 1)
                    val obj = res.asObj()
                    if (obj["ok"] == true && obj["tunnelId"].asStr().isNotEmpty()) {
                        h.lastOkAt = System.currentTimeMillis()
                        h.failures = 0
                        val tunnel = FreewebTunnel(
                            this, gw, obj["tunnelId"].asStr(), host, port,
                            chunkSize = obj["chunkSize"].asNum().toInt().let { if (it in 1024..131072) it else 16 * 1024 },
                            window = opts.window
                        )
                        tunnelHandlers[tunnel.tunnelId] = { msg -> tunnel.onMessage(msg) }
                        onOpen(tunnel)
                    } else {
                        val msg = obj["error"].asStr().ifEmpty { "tunnel refused" }
                        errors.add("${gw.take(8)}: $msg")
                        val isPolicy = Regex("blocked_|host_not_allowed|port_not_allowed|bad_url|bad_host|tunnel_disabled|too_many").containsMatchIn(msg)
                        if (!isPolicy) {
                            h.failures++
                            h.lastFailureAt = System.currentTimeMillis()
                        }
                        tryNext(index + 1)
                    }
                },
                onErr = { err ->
                    h.inflight = maxOf(0, h.inflight - 1)
                    errors.add("${gw.take(8)}: $err")
                    h.failures++
                    h.lastFailureAt = System.currentTimeMillis()
                    tryNext(index + 1)
                })
        }
        tryNext(0)
    }

    /** DNS lookup via any gateway's `gateway.dns` service (with failover). */
    fun resolveDns(name: String, type: String = "A", timeoutMs: Long = dnsTimeoutMs, onOk: (Map<String, Any?>) -> Unit, onErr: (String) -> Unit) {
        val candidates = gatewayDescriptions().map { it.nodeId }
        if (candidates.isEmpty()) return onErr("no gateway available in the mesh")
        val errors = ArrayList<String>()

        fun tryGw(i: Int) {
            if (i >= candidates.size || i >= 4) return onErr("dns failed: ${errors.joinToString("; ")}")
            request(candidates[i], "gateway.dns", linkedMapOf("name" to name, "type" to type), timeoutMs, { res ->
                onOk(res.asObj())
            }, { err ->
                errors.add("${candidates[i].take(8)}: $err")
                tryGw(i + 1)
            })
        }
        tryGw(0)
    }

    /** Send a tunnel NOTIFY (used by FreewebTunnel). */
    internal fun sendTunnelNotify(gatewayId: String, payload: Map<String, Any?>) {
        notify(gatewayId, "tunnel", payload) { ok -> if (!ok) System.err.println("tunnel notify failed") }
    }

    /**
     * Fetch an http(s) URL through the best gateway (`gateway.http`), with
     * gateway failover — the in-app equivalent of engine.fetchUrl(). Works
     * with no external daemon: the phone's own embedded FUNP node does it.
     */
    fun fetchHttp(url: String, timeoutMs: Long = requestTimeoutMs, onOk: (status: Int, contentType: String, bytes: ByteArray, via: String, elapsedMs: Long) -> Unit, onErr: (String) -> Unit) {
        val candidates = gatewayDescriptions().map { it.nodeId }
        if (candidates.isEmpty()) return onErr("لا توجد بوابة متاحة في الشبكة (no gateway available in the mesh)")
        val errors = ArrayList<String>()
        val startedAt = System.currentTimeMillis()
        val payload = linkedMapOf<String, Any?>(
            "url" to url, "method" to "GET", "headers" to emptyMap<String, String>(),
            "body" to null, "maxBytes" to 2 * 1024 * 1024
        )

        fun tryNext(index: Int) {
            if (index >= candidates.size || index >= 8) return onErr("كل البوابات فشلت: ${errors.joinToString("; ")}")
            val gw = candidates[index]
            val h = gwHealth.getOrPut(gw) { GwHealth() }
            h.inflight++
            request(gw, "gateway.http", payload, timeoutMs,
                onOk = { res ->
                    h.inflight = maxOf(0, h.inflight - 1)
                    val obj = res.asObj()
                    val bodyB64 = obj["body"].asStr()
                    val body = try { if (bodyB64.isEmpty()) ByteArray(0) else B64u.dec(bodyB64) } catch (e: Exception) { ByteArray(0) }
                    h.lastOkAt = System.currentTimeMillis()
                    h.failures = 0
                    h.latencyMs = (System.currentTimeMillis() - startedAt).toDouble()
                    val headers = obj["headers"].asObj()
                    var ct = "application/octet-stream"
                    for ((k, v) in headers) if (k.equals("content-type", ignoreCase = true)) ct = v.toString()
                    onOk(obj["status"].asNum().toInt(), ct, body, gw, System.currentTimeMillis() - startedAt)
                },
                onErr = { err ->
                    h.inflight = maxOf(0, h.inflight - 1)
                    errors.add("${gw.take(8)}: $err")
                    val isPolicy = Regex("blocked_|host_not_allowed|bad_url|bad_scheme|blocked_port|method_not_allowed").containsMatchIn(err)
                    if (!isPolicy) {
                        h.failures++
                        h.lastFailureAt = System.currentTimeMillis()
                    }
                    tryNext(index + 1)
                })
        }
        tryNext(0)
    }

    /**
     * Becetti Web page fetch through the mesh (`web.get` on a node hosting the
     * site). Runs entirely inside the app with no external daemon.
     */
    fun webGet(nodeId: String, site: String, path: String, timeoutMs: Long = requestTimeoutMs, onOk: (Int, String, ByteArray) -> Unit, onErr: (String) -> Unit) {
        request(nodeId, "web.get", linkedMapOf("site" to site, "path" to path), timeoutMs,
            onOk = { res ->
                val obj = res.asObj()
                val bodyB64 = obj["body"].asStr()
                val body = try { if (bodyB64.isEmpty()) ByteArray(0) else B64u.dec(bodyB64) } catch (e: Exception) { ByteArray(0) }
                onOk(obj["status"].asNum().toInt(), obj["contentType"].asStr().ifEmpty { "application/octet-stream" }, body)
            },
            onErr = { err -> onErr(err) })
    }

    /** Resolve a BNS name ("alice.becetti") -> record, after asking peers if unknown. */
    fun resolveName(name: String, timeoutMs: Long = dnsTimeoutMs, onOk: (Map<String, Any?>?) -> Unit) {
        val canonical = if (name.contains('.')) name.lowercase() else "$name.becetti"
        val local = nameRecords[canonical]
        if (local != null) return onOk(local)
        // Ask direct neighbours for their name view (best effort, then answer).
        val peers = links.keys.toList()
        if (peers.isEmpty()) return onOk(null)
        val latch = java.util.concurrent.atomic.AtomicInteger(peers.size)
        for (peer in peers) {
            request(peer, "names.list", null, timeoutMs, onOk = { res ->
                val recs = res.asObj()["records"].asList()
                for (r in recs) {
                    val rec = r.asObj()
                    val n = rec["name"].asStr().lowercase()
                    if (n.isNotEmpty()) nameRecords.putIfAbsent(n, rec)
                }
                if (latch.decrementAndGet() == 0) onOk(nameRecords[canonical])
            }, onErr = {
                if (latch.decrementAndGet() == 0) onOk(nameRecords[canonical])
            })
        }
    }

    companion object {
        const val PROFILE_NORMAL = "normal"
        const val PROFILE_GEO = "geo"
        const val PROFILE_LEO = "leo"
    }
}

internal class TunnelOpts(
    val timeoutMs: Long = 10000,
    val gatewayNodeId: String? = null,
    val chunkSize: Int = 16 * 1024,
    val window: Int = 32
)

/**
 * Client side of a windowed byte-stream tunnel (mirrors tunnel.mjs#MeshTunnel).
 * Events via callbacks: onData(ByteArray), onClose(reason), onError(message).
 */
internal class FreewebTunnel(
    private val node: FreewebNode,
    val gatewayId: String,
    val tunnelId: String,
    val host: String,
    val port: Int,
    val chunkSize: Int = 16 * 1024,
    val window: Int = 32
) {
    @Volatile var closed = false
    private var nextSeq = 0
    private var nextExpected = 0
    private val outstanding = LinkedHashSet<Int>()
    private val sendQueue = ArrayDeque<ByteArray>()
    private var sendQueuedBytes = 0
    private val recvBuffer = HashMap<Int, ByteArray>()
    var onData: ((ByteArray) -> Unit)? = null
    var onClose: ((String) -> Unit)? = null
    var onError: ((String) -> Unit)? = null

    fun write(data: ByteArray): Boolean {
        if (closed) return false
        var off = 0
        while (off < data.size) {
            val n = minOf(chunkSize, data.size - off)
            val chunk = data.copyOfRange(off, off + n)
            sendQueue.addLast(chunk)
            sendQueuedBytes += n
            off += n
        }
        pump()
        return sendQueuedBytes < 1024 * 1024
    }

    private fun pump() {
        while (!closed && outstanding.size < window && sendQueue.isNotEmpty()) {
            val chunk = sendQueue.removeFirst()
            sendQueuedBytes = maxOf(0, sendQueuedBytes - chunk.size)
            val seq = nextSeq++
            outstanding.add(seq)
            node.sendTunnelNotify(gatewayId, linkedMapOf("id" to tunnelId, "k" to "d", "seq" to seq, "d" to B64u.enc(chunk)))
        }
    }

    private fun send(payload: Map<String, Any?>) {
        node.sendTunnelNotify(gatewayId, payload)
    }

    fun onMessage(msg: Map<String, Any?>) {
        when (msg["k"].asStr()) {
            "d" -> {
                if (closed) return
                val seq = msg["seq"].asNum().toInt()
                if (seq < nextExpected) return
                val chunk = try {
                    B64u.dec(msg["d"].asStr())
                } catch (e: Exception) {
                    return
                }
                if (chunk.size > chunkSize * 2) return
                recvBuffer.putIfAbsent(seq, chunk)
                val out = java.io.ByteArrayOutputStream()
                while (recvBuffer.containsKey(nextExpected)) {
                    out.write(recvBuffer.remove(nextExpected)!!)
                    nextExpected++
                }
                if (out.size() > 0) onData?.invoke(out.toByteArray())
                send(linkedMapOf("id" to tunnelId, "k" to "a", "a" to nextExpected))
            }
            "a" -> {
                val ack = msg["a"].asNum().toInt()
                outstanding.removeAll { it < ack }
                pump()
            }
            "c" -> {
                closed = true
                node.tunnelHandlers.remove(tunnelId)
                onClose?.invoke(msg["reason"].asStr().ifEmpty { "peer closed" })
            }
            "e" -> {
                closed = true
                node.tunnelHandlers.remove(tunnelId)
                onError?.invoke(msg["error"].asStr().ifEmpty { "tunnel error" })
                onClose?.invoke(msg["error"].asStr().ifEmpty { "tunnel error" })
            }
        }
    }

    fun end() {
        if (closed) return
        send(linkedMapOf("id" to tunnelId, "k" to "c", "reason" to "eof"))
    }

    fun destroy(reason: String = "client closed") {
        if (closed) return
        closed = true
        node.tunnelHandlers.remove(tunnelId)
        send(linkedMapOf("id" to tunnelId, "k" to "c", "reason" to reason))
    }
}
