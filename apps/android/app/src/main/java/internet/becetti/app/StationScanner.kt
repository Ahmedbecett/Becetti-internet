package internet.becetti.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap

/**
 * FREEWEB station discovery from the phone.
 *
 * Listens for the same LAN beacons the Node.js stations broadcast
 * (`FUNP-DISCOVER/1 {nodeId, name, port, proto, reply}` on UDP multicast
 * 239.255.66.66:46656), plus a direct scan of the Wi-Fi subnet's port 46656,
 * so the user never types an IP address.
 */
class StationScanner(private val context: Context) {

    data class Station(val nodeId: String, val name: String, val host: String, val port: Int, val seenAt: Long = System.currentTimeMillis())

    interface Callback {
        fun onStations(stations: List<Station>)
        fun onError(message: String)
    }

    private val stations = ConcurrentHashMap<String, Station>() // nodeId -> station
    @Volatile private var running = false
    private var multicast: WifiManager.MulticastLock? = null
    private var socket: DatagramSocket? = null
    private var callback: Callback? = null

    fun stationList(): List<Station> = stations.values.sortedBy { it.name }

    fun start(cb: Callback) {
        if (running) return
        running = true
        callback = cb
        acquireMulticastLock()
        val t = Thread({ discoveryLoop() }, "freeweb-discovery")
        t.isDaemon = true
        t.start()
    }

    fun stop() {
        running = false
        try {
            socket?.close()
        } catch (e: Throwable) {
        }
        socket = null
        try {
            multicast?.release()
        } catch (e: Throwable) {
        }
        multicast = null
    }

    private fun acquireMulticastLock() {
        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val lock = wm?.createMulticastLock("freeweb-discovery")
            lock?.setReferenceCounted(false)
            lock?.acquire()
            multicast = lock
        } catch (e: Throwable) {
        }
    }

    private fun discoveryLoop() {
        try {
            val ch = java.nio.channels.DatagramChannel.open(java.net.StandardProtocolFamily.INET)
            ch.setOption(java.net.StandardSocketOptions.SO_REUSEADDR, true)
            ch.bind(InetSocketAddress(46656))
            ch.socket().soTimeout = 2000
            val group = InetAddress.getByName("239.255.66.66")
            try {
                for (iface in NetworkInterface.getNetworkInterfaces()) {
                    if (iface.isUp && iface.supportsMulticast()) {
                        try {
                            ch.join(group, iface)
                        } catch (e: Throwable) {
                        }
                    }
                }
            } catch (e: Throwable) {
            }
            val sock = ch.socket()
            socket = sock
            // Make ourselves discoverable too: send one beacon so stations reply
            // with a unicast beacon back.
            sendBeacon(sock)
            var lastBeacon = System.currentTimeMillis()
            var subnetScanAt = 0L
            val buf = ByteArray(2048)
            while (running) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    sock.receive(pkt)
                    val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                    handleBeacon(text, pkt.address?.hostAddress ?: "")
                    emit()
                } catch (e: SocketTimeoutException) {
                    // idle; do periodic beacon + subnet scan below
                } catch (e: Throwable) {
                    if (!running) break
                }
                val now = System.currentTimeMillis()
                if (now - lastBeacon > 4000) {
                    lastBeacon = now
                    sendBeacon(sock)
                }
                if (now - subnetScanAt > 6000) {
                    subnetScanAt = now
                    scanSubnet()
                }
            }
        } catch (e: Throwable) {
            if (running) callback?.onError("discovery: ${e.message}")
        }
    }

    private fun sendBeacon(sock: DatagramSocket) {
        try {
            val body = "FUNP-DISCOVER/1 {\"nodeId\":\"${phoneDiscoveryId()}\",\"name\":\"phone-scanner\",\"proto\":1,\"port\":0,\"reply\":false}"
            val bytes = body.toByteArray(Charsets.UTF_8)
            val pkt = DatagramPacket(bytes, bytes.size, InetAddress.getByName("239.255.66.66"), 46656)
            sock.send(pkt)
        } catch (e: Throwable) {
        }
    }

    private fun phoneDiscoveryId(): String {
        // A stable, non-secret discovery id (NOT an identity key) so stations reply.
        val id = "phone-" + Integer.toHexString(context.packageName.hashCode())
        return id
    }

    private fun handleBeacon(text: String, fromHost: String) {
        if (!text.startsWith("FUNP-DISCOVER/1 ")) return
        val json = text.substringAfter("FUNP-DISCOVER/1 ")
        val obj = try {
            Json.parse(json).asObj()
        } catch (e: Exception) {
            return
        }
        val nodeId = obj["nodeId"].asStr()
        val port = obj["port"].asNum().toInt()
        if (nodeId.isEmpty() || port <= 0 || port > 65535) return
        if (nodeId.startsWith("phone-")) return
        if (fromHost.isEmpty()) return
        val st = Station(nodeId, obj["name"].asStr().ifEmpty { nodeId.take(8) }, fromHost, port)
        stations[nodeId] = st
    }

    /** Probe the local Wi-Fi subnet for hosts listening on the FUNP port. */
    private fun scanSubnet() {
        val hosts = localSubnetHosts()
        if (hosts.isEmpty()) return
        for (host in hosts) {
            Thread({
                try {
                    val s = java.net.Socket()
                    s.connect(InetSocketAddress(host, 46656), 180)
                    s.close()
                    // Something is on 46656 there; wait for its beacon, or add as a
                    // generic station once discovered via UDP.
                } catch (e: Throwable) {
                }
            }, "freeweb-scan").start()
        }
    }

    private fun localSubnetHosts(): List<String> {
        val out = ArrayList<String>()
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return out
            val network: Network? = cm.activeNetwork
            if (network != null) {
                val props = cm.getLinkProperties(network)
                for (addr in props?.linkAddresses ?: emptyList()) {
                    val ip = addr.address?.hostAddress ?: continue
                    if (ip.contains(":")) continue // IPv4 only
                    val prefix = addr.prefixLength
                    if (prefix < 24) continue // avoid scanning big networks
                    val parts = ip.split(".")
                    if (parts.size != 4) continue
                    val base = parts[0] + "." + parts[1] + "." + parts[2] + "."
                    for (i in 1..254) {
                        if (i == parts[3].toIntOrNull()) continue
                        out.add(base + i)
                    }
                }
            }
        } catch (e: Throwable) {
        }
        return out
    }

    private fun emit() {
        callback?.onStations(stationList())
    }
}
