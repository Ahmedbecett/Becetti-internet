package internet.becetti.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap

/**
 * FREEWEB VPN (user mode).
 *
 * Makes *ordinary* browsing work on a phone with no mobile data:
 *
 *   Chrome / any app ──▶ Android VPN (this service)
 *        │  DNS  ──▶ tun 10.77.0.53 ──▶ in-app DNS responder ──▶ mesh gateway.dns
 *        │  HTTP(S) ──▶ Android's per-VPN HTTP proxy (API 29+)
 *        │              ──▶ in-app CONNECT proxy (127.0.0.1) ──▶ mesh tunnel ──▶ gateway ──▶ internet
 *
 * TLS is end-to-end: the in-app proxy relays bytes through a FUNP tunnel to
 * the destination; the gateway only sees host:port (no MITM).
 *
 * Honest scope: apps that ignore the Android HTTP proxy and do raw TCP/UDP
 * (rare for browsers; e.g. some games) are not carried — a full user-space
 * TCP/IP stack is future work. This is documented in the README.
 */
class BecettiVpnService : VpnService() {

    companion object {
        const val ACTION_START = "internet.becetti.app.VPN_START"
        const val ACTION_STOP = "internet.becetti.app.VPN_STOP"
        const val ACTION_STATUS = "internet.becetti.app.VPN_STATUS"
        const val EXTRA_STATION_HOST = "station_host"
        const val EXTRA_STATION_PORT = "station_port"
        const val EXTRA_NAME = "name"
        const val EXTRA_PROXY_PORT = "proxy_port"
        const val EXTRA_ROLE = "role"
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_TRANSPORT = "transport"
        /** Newline-separated directory text to auto-switch through (optional). */
        const val EXTRA_DIRECTORY = "directory"
        const val ROLE_USER = "user"
        const val ROLE_NODE = "node"
        const val NOTIF_ID = 46656
        const val CHANNEL_ID = "freeweb-vpn"

        const val TUN_ADDRESS = "10.77.0.1"
        const val TUN_DNS = "10.77.0.53"
        const val LOCAL_PROXY_PORT = 46671

        @Volatile var running = false
        @Volatile var statusLine = "غير متصل"
        @Volatile var lastError: String? = null
        @Volatile var vpnNodeId: String? = null
        @Volatile var gatewayCount = 0
        @Volatile var dnsCount = 0
        @Volatile var tunnelCount = 0
        @Volatile var bytesUp = 0L
        @Volatile var bytesDown = 0L
        /** The running node, so the in-app browser can reuse it without a second link. */
        @Volatile internal var currentNode: FreewebNode? = null
        @Volatile var transportKind = FunpTransportKind.WS
        @Volatile var profileName = FreewebNode.PROFILE_NORMAL
        @Volatile var activeStation: String? = null
        @Volatile var switchCount = 0
    }

    private var tun: ParcelFileDescriptor? = null
    private var node: FreewebNode? = null
    private var proxy: FreewebProxyServer? = null
    private var thread: Thread? = null
    private var switcher: StationSwitcher? = null
    @Volatile private var stopped = false

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopEverything()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                val host = intent.getStringExtra(EXTRA_STATION_HOST) ?: return START_NOT_STICKY
                val port = intent.getIntExtra(EXTRA_STATION_PORT, 46656)
                val name = intent.getStringExtra(EXTRA_NAME) ?: "freeweb-phone"
                val role = intent.getStringExtra(EXTRA_ROLE) ?: ROLE_USER
                val profile = intent.getStringExtra(EXTRA_PROFILE) ?: FreewebNode.PROFILE_NORMAL
                val transport = intent.getStringExtra(EXTRA_TRANSPORT) ?: FunpTransportKind.WS
                val directoryText = intent.getStringExtra(EXTRA_DIRECTORY) ?: ""
                transportKind = transport
                profileName = profile
                startForeground(NOTIF_ID, buildNotification("FREEWEB VPN", "جارٍ الاتصال بالمحطة $host:$port…"))
                Thread({ startVpn(host, port, name, role, profile, transport, directoryText) }, "freeweb-vpn-start").start()
                return START_STICKY
            }
        }
        return START_STICKY
    }

    private fun startVpn(host: String, port: Int, name: String, role: String, profile: String = FreewebNode.PROFILE_NORMAL, transport: String = FunpTransportKind.WS, directoryText: String = "") {
        try {
            stopped = false
            lastError = null
            statusLine = "جارٍ الاتصال بالمحطة…"
            val identity = IdentityStore.loadOrCreate(this)
            val n = FreewebNode(identity, name, profile)
            node = n
            currentNode = n
            n.start()

            // 1) Local HTTP CONNECT proxy (loops back through the mesh tunnels).
            val p = FreewebProxyServer(n, LOCAL_PROXY_PORT)
            p.start()
            proxy = p

            // 2) TUN device.
            val builder = Builder()
                .setSession("FREEWEB")
                .setMtu(1500)
                .addAddress(TUN_ADDRESS, 24)
                .addDnsServer(TUN_DNS)
                .addRoute("0.0.0.0", 0)
            // Our own sockets (link to the station, loopback proxy) must bypass the VPN.
            try {
                builder.addDisallowedApplication(packageName)
            } catch (e: Throwable) {
                /* ignored */
            }
            if (Build.VERSION.SDK_INT >= 29) {
                try {
                    val proxyInfo = android.net.ProxyInfo.buildDirectProxy("127.0.0.1", LOCAL_PROXY_PORT)
                    builder.setHttpProxy(proxyInfo)
                } catch (e: Throwable) {
                    /* ignored */
                }
            }
            val fd = builder.establish() ?: throw IllegalStateException("VPN permission not granted or TUN unavailable")
            tun = fd

            // 3) Link the mesh node to a station. If a directory was supplied,
            //    try the entered station first, then every directory entry,
            //    and auto-switch on `link_down` (the world directory).
            val entries = ArrayList<GatewayDirectory.Entry>()
            if (host.isNotEmpty()) {
                entries.add(GatewayDirectory.Entry("primary", host, port, transport))
            }
            for (e in GatewayDirectory.parse(directoryText).entries) {
                if (entries.none { it.key == e.key }) entries.add(e)
            }
            switcher = StationSwitcher({ entry, cb ->
                val before = vpnNodeId
                n.dial(entry.host, entry.port, entry.transport, onReady = { peerId ->
                    vpnNodeId = identity.nodeId
                    activeStation = "${entry.host}:${entry.port}"
                    if (before != null) switchCount++
                    statusLine = "متصل بالمحطة ${entry.name} ${entry.host}:${entry.port} (${peerId.take(8)}…)"
                    notifyStatus("FREEWEB VPN", "متصل بالمحطة ${entry.name} — ابحث عن البوابات")
                    cb(true)
                }, onError = { err ->
                    lastError = err.message
                    statusLine = "فشل الاتصال بـ ${entry.host}:${entry.port}: ${err.message}"
                    cb(false)
                })
            })
            switcher?.setEntries(entries)
            n.onEvent = { kind, detail ->
                if (kind == "link_down" && !stopped) {
                    // Our station went away (or a different station died): try the next.
                    val switched = switcher?.onLinkDown(object : StationSwitcher.Listener {
                        override fun onAttempt(entry: GatewayDirectory.Entry, attempt: Int, total: Int) {
                            statusLine = "انقطع الاتصال — أجرّب ${entry.name} (${entry.host}:${entry.port}) [$attempt/$total]"
                            notifyStatus("FREEWEB VPN", statusLine)
                        }

                        override fun onConnected(entry: GatewayDirectory.Entry) {
                            statusLine = "تم التبديل إلى ${entry.name} (${entry.host}:${entry.port})"
                        }

                        override fun onExhausted(tried: List<GatewayDirectory.Entry>) {
                            statusLine = "لا توجد محطة بديلة متاحة (${tried.size} جُرّبت)"
                        }
                    }) ?: false
                    if (!switched) statusLine = "انقطع الاتصال بالمحطة"
                }
            }
            if (entries.isNotEmpty()) {
                switcher?.connect(object : StationSwitcher.Listener {
                    override fun onAttempt(entry: GatewayDirectory.Entry, attempt: Int, total: Int) {
                        statusLine = "أجرّب المحطة ${entry.name} (${entry.host}:${entry.port}) [$attempt/$total]"
                    }

                    override fun onConnected(entry: GatewayDirectory.Entry) {
                        statusLine = "متصل بالمحطة ${entry.name} (${entry.host}:${entry.port})"
                    }

                    override fun onExhausted(tried: List<GatewayDirectory.Entry>) {
                        lastError = "no station answered (${tried.size} tried)"
                        statusLine = "لم يستجب أي عنوان من القائمة (${tried.size} محاولة)"
                        notifyStatus("FREEWEB VPN", statusLine)
                    }
                })
            }

            // 4) Answer DNS over the TUN device.
            running = true
            statusLine = "VPN فعّال — DNS عبر الشبكة على $TUN_DNS"
            notifyStatus("FREEWEB VPN", "VPN فعّال — DNS عبر الشبكة، وHTTP(S) عبر المنفذ المحلي $LOCAL_PROXY_PORT")
            val t = Thread({ dnsLoop(fd) }, "freeweb-vpn-dns")
            t.isDaemon = true
            thread = t
            t.start()

            // Periodic status refresh (gateway count) for the UI.
            while (!stopped) {
                gatewayCount = n.gatewayDescriptions().size
                Thread.sleep(2000)
            }
        } catch (e: Throwable) {
            lastError = e.message ?: e.toString()
            statusLine = "فشل تشغيل VPN: ${lastError}"
            notifyStatus("FREEWEB VPN", statusLine)
            stopEverything()
        }
    }

    // -----------------------------------------------------------------------
    // DNS over TUN: parse UDP/53 queries and answer from mesh gateway.dns
    // -----------------------------------------------------------------------

    private fun dnsLoop(fd: ParcelFileDescriptor) {
        try {
            FileInputStream(fd.fileDescriptor).use { input ->
                FileOutputStream(fd.fileDescriptor).use { output ->
                    val buf = ByteArray(32767)
                    while (!stopped) {
                        val n = try {
                            input.read(buf)
                        } catch (e: Throwable) {
                            break
                        }
                        if (n <= 0) continue
                        val pkt = buf.copyOf(n)
                        // Only IPv4 UDP to 10.77.0.53:53
                        val parsed = parseUdpDns(pkt) ?: continue
                        val nodeRef = node ?: continue
                        val qname = parsed.name
                        val qtype = if (parsed.qtype == 28) "AAAA" else "A"
                        nodeRef.resolveDns(qname, qtype, onOk = { res ->
                            dnsCount++
                            val resp = buildDnsResponse(parsed, res)
                            if (resp != null) {
                                val ip = buildIpv4Udp(pkt, parsed, resp)
                                synchronized(output) {
                                    try {
                                        output.write(ip)
                                    } catch (e: Throwable) {
                                    }
                                }
                            }
                        }, onErr = {
                            val resp = buildDnsResponse(parsed, emptyMap())
                            if (resp != null) {
                                val ip = buildIpv4Udp(pkt, parsed, resp)
                                synchronized(output) {
                                    try {
                                        output.write(ip)
                                    } catch (e: Throwable) {
                                    }
                                }
                            }
                        })
                    }
                }
            }
        } catch (e: Throwable) {
            if (!stopped) lastError = "dns loop: ${e.message}"
        }
    }

    private class DnsQuery(
        val id: Int, val srcIp: ByteArray, val srcPort: Int, val dstIp: ByteArray,
        val name: String, val qtype: Int, val questionEnd: Int, val raw: ByteArray
    )

    private fun parseUdpDns(pkt: ByteArray): DnsQuery? {
        if (pkt.size < 20 + 8 + 12) return null
        val version = (pkt[0].toInt() ushr 4) and 0xf
        if (version != 4) return null
        val ihl = (pkt[0].toInt() and 0xf) * 4
        if (ihl < 20 || pkt.size < ihl + 8) return null
        if ((pkt[9].toInt() and 0xff) != 17) return null // UDP
        val srcIp = pkt.copyOfRange(12, 16)
        val dstIp = pkt.copyOfRange(16, 20)
        val srcPort = ((pkt[ihl].toInt() and 0xff) shl 8) or (pkt[ihl + 1].toInt() and 0xff)
        val dstPort = ((pkt[ihl + 2].toInt() and 0xff) shl 8) or (pkt[ihl + 3].toInt() and 0xff)
        if (dstPort != 53) return null
        val uoff = ihl + 8
        if (pkt.size < uoff + 12) return null
        // DNS header
        val id = ((pkt[uoff].toInt() and 0xff) shl 8) or (pkt[uoff + 1].toInt() and 0xff)
        val qdcount = ((pkt[uoff + 4].toInt() and 0xff) shl 8) or (pkt[uoff + 5].toInt() and 0xff)
        if (qdcount < 1) return null
        // QNAME
        var off = uoff + 12
        val labels = ArrayList<String>()
        while (off < pkt.size) {
            val len = pkt[off].toInt() and 0xff
            if (len == 0) {
                off++
                break
            }
            if (len > 63 || off + 1 + len > pkt.size) return null
            labels.add(String(pkt, off + 1, len, Charsets.US_ASCII))
            off += 1 + len
        }
        if (off + 4 > pkt.size) return null
        val qtype = ((pkt[off].toInt() and 0xff) shl 8) or (pkt[off + 1].toInt() and 0xff)
        val questionEnd = off + 4
        val name = labels.joinToString(".").lowercase()
        return DnsQuery(id, srcIp, srcPort, dstIp, name, qtype, questionEnd, pkt)
    }

    private fun buildDnsResponse(q: DnsQuery, res: Map<String, Any?>): ByteArray? {
        val answers = res["answers"].asList()
        val rcode = res["rcode"]?.asNum()?.toInt()?.let { if (it == 0) 0 else if (it == 3) 3 else 2 } ?: 2
        // Copy question section verbatim.
        val uoff = ((q.raw[0].toInt() and 0xf) * 4) + 8
        val qlen = q.questionEnd - (uoff + 12)
        if (qlen < 0) return null
        val out = java.io.ByteArrayOutputStream()
        // Header
        out.write((q.id ushr 8) and 0xff); out.write(q.id and 0xff)
        out.write(0x81); out.write(0x80) // QR=1, RD=1, RA=1
        out.write(0); out.write(1) // QDCOUNT=1
        val anCount = if (rcode == 0) answers.size else 0
        out.write((anCount ushr 8) and 0xff); out.write(anCount and 0xff)
        out.write(0); out.write(0); out.write(0); out.write(0) // NS, AR
        // Question
        out.write(q.raw, uoff + 12, qlen)
        // Answers (A records only)
        if (rcode == 0) {
            for (a in answers) {
                val obj = a.asObj()
                if (obj["type"].asStr() != "A") continue
                out.write(0xC0); out.write(0x0C) // pointer to QNAME
                out.write(0); out.write(1) // TYPE A
                out.write(0); out.write(1) // CLASS IN
                val ttl = obj["ttl"].asNum().let { if (it > 0) it else 60 }.toInt()
                out.write((ttl ushr 24) and 0xff); out.write((ttl ushr 16) and 0xff)
                out.write((ttl ushr 8) and 0xff); out.write(ttl and 0xff)
                out.write(0); out.write(4) // RDLENGTH
                val ip = (obj["address"].asStr()).split(".")
                if (ip.size == 4) {
                    for (part in ip) out.write((part.toIntOrNull() ?: 0) and 0xff)
                } else {
                    out.write(0); out.write(0); out.write(0); out.write(0)
                }
            }
        }
        val bytes = out.toByteArray()
        // Patch RCODE in flags (low 4 bits of byte 3)
        bytes[3] = ((bytes[3].toInt() and 0xF0) or (rcode and 0xF)).toByte()
        return bytes
    }

    /** Wrap a DNS response in IPv4+UDP, swapping src/dst of the query. */
    private fun buildIpv4Udp(query: ByteArray, q: DnsQuery, payload: ByteArray): ByteArray {
        val ihl = 20
        val udpLen = 8 + payload.size
        val total = ihl + udpLen
        val out = ByteArray(total)
        out[0] = 0x45
        out[1] = 0
        out[2] = ((total ushr 8) and 0xff).toByte()
        out[3] = (total and 0xff).toByte()
        out[4] = 0; out[5] = 0
        out[6] = 0x40 // DF
        out[7] = 0
        out[8] = 64 // TTL
        out[9] = 17 // UDP
        // src = original dst (10.77.0.53), dst = original src
        System.arraycopy(q.dstIp, 0, out, 12, 4)
        System.arraycopy(q.srcIp, 0, out, 16, 4)
        // IPv4 checksum
        var sum = 0
        for (i in 0 until 20 step 2) {
            sum += ((out[i].toInt() and 0xff) shl 8) or (out[i + 1].toInt() and 0xff)
        }
        while (sum shr 16 != 0) sum = (sum and 0xffff) + (sum shr 16)
        val csum = sum.inv() and 0xffff
        out[10] = (csum ushr 8).toByte()
        out[11] = csum.toByte()
        // UDP header: src=53, dst=query srcPort
        out[20] = 0; out[21] = 53
        out[22] = ((q.srcPort ushr 8) and 0xff).toByte()
        out[23] = (q.srcPort and 0xff).toByte()
        out[24] = ((udpLen ushr 8) and 0xff).toByte()
        out[25] = (udpLen and 0xff).toByte()
        out[26] = 0; out[27] = 0 // checksum 0 = optional for IPv4 UDP
        System.arraycopy(payload, 0, out, 28, payload.size)
        return out
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    private fun stopEverything() {
        stopped = true
        try {
            switcher?.cancel()
        } catch (e: Throwable) {
        }
        switcher = null
        running = false
        try {
            proxy?.stop()
        } catch (e: Throwable) {
        }
        proxy = null
        val n0 = node
        try {
            node?.stop()
        } catch (e: Throwable) {
        }
        node = null
        if (currentNode === n0) currentNode = null
        try {
            tun?.close()
        } catch (e: Throwable) {
        }
        tun = null
        statusLine = "غير متصل"
        try {
            stopForeground(true)
        } catch (e: Throwable) {
        }
        stopSelf()
    }

    override fun onRevoke() {
        stopEverything()
        super.onRevoke()
    }

    override fun onDestroy() {
        stopEverything()
        super.onDestroy()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = NotificationChannel(CHANNEL_ID, "FREEWEB VPN", NotificationManager.IMPORTANCE_LOW)
            ch.description = "حالة اتصال VPN بشبكة FREEWEB"
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(title: String, text: String): Notification {
        val intent = Intent(this, MainActivity::class.java)
        val flags = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE else PendingIntent.FLAG_UPDATE_CURRENT
        val pi = PendingIntent.getActivity(this, 0, intent, flags)
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else @Suppress("DEPRECATION") Notification.Builder(this)
        return builder
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }

    private fun notifyStatus(title: String, text: String) {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            nm.notify(NOTIF_ID, buildNotification(title, text))
        } catch (e: Throwable) {
        }
    }
}

/**
 * In-app HTTP proxy (CONNECT + absolute-form GET) backed by mesh tunnels.
 * Runs on 127.0.0.1 inside the app process; Android's per-VPN HTTP proxy
 * (API 29+) points browsers here, and each request is tunnelled through a
 * FUNP gateway so TLS stays end-to-end.
 */
internal class FreewebProxyServer(private val node: FreewebNode, private val port: Int) {
    private var server: java.net.ServerSocket? = null
    @Volatile private var stopped = false

    fun start() {
        val ss = java.net.ServerSocket()
        ss.reuseAddress = true
        ss.bind(java.net.InetSocketAddress("127.0.0.1", port))
        server = ss
        Thread({
            while (!stopped) {
                val sock = try {
                    ss.accept()
                } catch (e: Throwable) {
                    break
                }
                Thread({ handle(sock) }, "freeweb-proxy-conn").start()
            }
        }, "freeweb-proxy").start()
    }

    fun stop() {
        stopped = true
        try {
            server?.close()
        } catch (e: Throwable) {
        }
    }

    private fun handle(sock: java.net.Socket) {
        try {
            val input = java.io.BufferedInputStream(sock.getInputStream())
            val output = sock.getOutputStream()
            // Read request head
            val head = ByteArray(16384)
            var headLen = 0
            while (headLen < head.size) {
                val b = input.read()
                if (b < 0) break
                head[headLen++] = b.toByte()
                if (headLen >= 4 && head[headLen - 4] == '\r'.code.toByte() && head[headLen - 3] == '\n'.code.toByte() &&
                    head[headLen - 2] == '\r'.code.toByte() && head[headLen - 1] == '\n'.code.toByte()
                ) break
            }
            if (headLen == 0) return
            val text = String(head, 0, headLen, Charsets.ISO_8859_1)
            val requestLine = text.lineSequence().firstOrNull() ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 3) return
            val method = parts[0].uppercase()
            val target = parts[1]

            var host: String
            var hostPort: Int
            var initial: ByteArray
            if (method == "CONNECT") {
                val hp = target.split(":")
                host = hp[0].lowercase()
                hostPort = hp.getOrNull(1)?.toIntOrNull() ?: 443
                initial = ByteArray(0)
            } else {
                // absolute-form: GET http://host:port/path HTTP/1.1
                val withoutScheme = target.substringAfter("://", target)
                val hostPart = withoutScheme.substringBefore("/")
                val path = "/" + withoutScheme.substringAfter("/", "")
                val hp = hostPart.split(":")
                host = hp[0].lowercase()
                hostPort = hp.getOrNull(1)?.toIntOrNull() ?: 80
                // Rewrite request line to origin-form and pass through
                val rest = text.substringAfter("\r\n", "")
                val newHead = "$method $path HTTP/1.1\r\n$rest"
                initial = newHead.toByteArray(Charsets.ISO_8859_1)
            }

            val tunnel = openTunnelSync(host, hostPort, maxOf(12000L, node.tunnelTimeoutMs))
            if (tunnel == null) {
                output.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                output.flush()
                sock.close()
                return
            }
            BecettiVpnService.tunnelCount++
            if (initial.isNotEmpty()) tunnel.write(initial)

            if (method == "CONNECT") {
                output.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
                output.flush()
            }

            tunnel.onData = { data ->
                try {
                    output.write(data)
                    output.flush()
                    BecettiVpnService.bytesDown += data.size
                } catch (e: Throwable) {
                    tunnel.destroy("client write failed")
                }
            }
            tunnel.onClose = { reason ->
                try {
                    sock.close()
                } catch (e: Throwable) {
                }
            }
            tunnel.onError = { err ->
                try {
                    sock.close()
                } catch (e: Throwable) {
                }
            }

            // Client -> tunnel
            val buf = ByteArray(16384)
            while (!stopped) {
                val n = try {
                    input.read(buf)
                } catch (e: Throwable) {
                    break
                }
                if (n < 0) break
                if (n > 0) {
                    tunnel.write(buf.copyOf(n))
                    BecettiVpnService.bytesUp += n
                }
            }
            tunnel.end()
        } catch (e: Throwable) {
            try {
                sock.close()
            } catch (ignored: Throwable) {
            }
        }
    }

    private fun openTunnelSync(host: String, port: Int, timeoutMs: Long): FreewebTunnel? {
        val latch = java.util.concurrent.CountDownLatch(1)
        var result: FreewebTunnel? = null
        node.openTunnel(host, port, TunnelOpts(timeoutMs = timeoutMs),
            onOpen = { t ->
                result = t
                latch.countDown()
            },
            onErr = { latch.countDown() })
        latch.await(timeoutMs + 2000, java.util.concurrent.TimeUnit.MILLISECONDS)
        return result
    }
}

/** Persists the phone's Ed25519 identity (its FUNP nodeId) in app-private storage. */
internal object IdentityStore {
    fun loadOrCreate(ctx: android.content.Context): FreewebIdentity {
        val file = java.io.File(ctx.filesDir, "freeweb-identity.json")
        try {
            if (file.exists()) {
                val text = file.readText()
                val id = FreewebIdentity.fromStorage(text)
                return FreewebIdentity(id.seed, ctx.packageName.let { if (it.isEmpty()) "phone" else "phone" })
            }
        } catch (e: Throwable) {
            /* fall through to regenerate */
        }
        val id = FreewebIdentity.generate("phone")
        try {
            file.writeText(id.toJson())
        } catch (e: Throwable) {
        }
        return id
    }
}
