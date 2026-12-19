package internet.becetti.app

/**
 * Host-JVM harness that runs the exact Kotlin FUNP engine shipped in the APK
 * (FreewebCrypto/Noise/Packet/Node) so a Node.js test can prove wire
 * compatibility against packages/funp-core (real Noise XX, real signed packets).
 *
 * It is NOT part of the APK (lives under test/, compiled only by
 * apps/android/test/interop.sh).
 *
 * Line protocol on stdin/stdout:
 *   (on link)  READY <nodeId> PEER <peerNodeId>
 *   fetch <url>          -> FETCH_OK <status> <bytes>   | FETCH_ERR <msg>
 *   dns <name>           -> DNS_OK <address>            | DNS_ERR <msg>
 *   tunnel <host> <port> <text> -> TUNNEL_OK <echo text> | TUNNEL_ERR <msg>
 *   gateways             -> GATEWAYS <n> <id8:cost,...>
 *   ping                 -> PONG
 */
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

private fun out(line: String) {
    synchronized(System.out) {
        System.out.println(line)
        System.out.flush()
    }
}

fun main(args: Array<String>) {
    if (args.size < 2) {
        out("USAGE bridge <host:port> [name]")
        return
    }
    val name = args.getOrElse(1) { "kotlin-phone" }
    val identity = FreewebIdentity.generate("kotlin-bridge")
    val node = FreewebNode(identity, name)
    node.start()
    node.onEvent = { ev, data ->
        if (ev == "link_up" || ev == "link_down") out("EVENT $ev $data")
    }
    val (host, portStr) = args[0].split(":")
    node.dial(host, portStr.toInt(), onReady = { peerId ->
        out("READY ${identity.nodeId} PEER $peerId")
    }, onError = { err ->
        out("DIAL_ERR ${err.message}")
    })

    val reader = BufferedReader(InputStreamReader(System.`in`))
    while (true) {
        val line = reader.readLine() ?: break
        val parts = line.trim().split(" ")
        if (parts.isEmpty() || parts[0].isEmpty()) continue
        when (parts[0]) {
            "ping" -> out("PONG")
            "stats" -> out("STATS " + node.dbg.entries.joinToString(",") { "${it.key}=${it.value}" } + " topo=" + node.topology.nodes.size)
            "gateways" -> {
                val gws = node.gatewayDescriptions()
                out("GATEWAYS ${gws.size} " + gws.joinToString(",") { "${it.nodeId.take(8)}:${"%.2f".format(it.cost)}" })
            }
            "fetch" -> {
                val url = parts.getOrElse(1) { "" }
                val gws = node.gatewayDescriptions()
                if (gws.isEmpty()) {
                    out("FETCH_ERR no_gateway")
                    continue
                }
                val latch = CountDownLatch(1)
                node.request(
                    gws[0].nodeId, "gateway.http",
                    linkedMapOf(
                        "url" to url, "method" to "GET", "headers" to emptyMap<String, String>(),
                        "body" to null, "maxBytes" to 262144
                    ),
                    8000,
                    onOk = { res ->
                        val obj = res.asObj()
                        val bodyB64 = obj["body"].asStr()
                        val bodyBytes = if (bodyB64.isNotEmpty()) runCatching { B64u.dec(bodyB64) }.getOrDefault(ByteArray(0)) else ByteArray(0)
                        out("FETCH_OK ${obj["status"].asNum()} ${bodyBytes.size}")
                        latch.countDown()
                    },
                    onErr = { err ->
                        out("FETCH_ERR $err")
                        latch.countDown()
                    }
                )
                latch.await(9, TimeUnit.SECONDS)
            }
            "dns" -> {
                val dnsName = parts.getOrElse(1) { "" }
                val latch = CountDownLatch(1)
                node.resolveDns(dnsName, "A", 6000, onOk = { res ->
                    val ans = res["answers"].asList().firstOrNull().asObj()
                    out("DNS_OK ${ans["address"].asStr()}")
                    latch.countDown()
                }, onErr = { err ->
                    out("DNS_ERR $err")
                    latch.countDown()
                })
                latch.await(7, TimeUnit.SECONDS)
            }
            "tunnel" -> {
                // tunnel <host> <port> <text>: open a tunnel, send text, print echo.
                val tHost = parts.getOrElse(1) { "" }
                val tPort = parts.getOrElse(2) { "0" }.toIntOrNull() ?: 0
                val text = parts.drop(3).joinToString(" ")
                val payload = text.toByteArray(Charsets.UTF_8)
                val latch = CountDownLatch(1)
                val received = AtomicReference(ByteArray(0))
                node.openTunnel(
                    tHost, tPort, TunnelOpts(timeoutMs = 8000),
                    onOpen = { tunnel ->
                        System.err.println("BRIDGE: tunnel opened id=${tunnel.tunnelId} gw=${tunnel.gatewayId.take(8)} host=${tunnel.host}:${tunnel.port}")
                        val buf = java.io.ByteArrayOutputStream()
                        tunnel.onData = { data ->
                            buf.write(data)
                            if (buf.size() >= payload.size) {
                                received.set(buf.toByteArray())
                                out("TUNNEL_OK ${String(received.get(), Charsets.UTF_8)}")
                                tunnel.destroy()
                                latch.countDown()
                            }
                        }
                        tunnel.onError = { err ->
                            out("TUNNEL_ERR $err")
                            latch.countDown()
                        }
                        tunnel.onClose = { reason ->
                            if (latch.count > 0) {
                                out("TUNNEL_ERR closed: $reason")
                                latch.countDown()
                            }
                        }
                        tunnel.write(payload)
                    },
                    onErr = { err ->
                        out("TUNNEL_ERR $err")
                        latch.countDown()
                    }
                )
                latch.await(10, TimeUnit.SECONDS)
            }
            "quit" -> {
                node.stop()
                return
            }
            else -> out("UNKNOWN ${parts[0]}")
        }
    }
    node.stop()
}
