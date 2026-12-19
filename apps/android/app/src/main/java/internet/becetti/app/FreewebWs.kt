package internet.becetti.app

import java.io.BufferedInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Minimal RFC 6455 WebSocket *client* over a plain TCP socket.
 *
 * FUNP links are WebSocket binary frames (see network.mjs); everything inside
 * is Noise-encrypted, so no TLS layer is needed here — the transport is only
 * a framing carrier between phone and station/relay.
 *
 * Supports: binary + text frames, fragmentation, masked client frames,
 * ping/pong, close. One reader thread, writes are synchronized.
 */
internal class MiniWebSocket private constructor(
    private val socket: Socket,
    private val input: InputStream,
    private val output: OutputStream
) : FreewebTransport {
    typealias Listener = FreewebTransport.Listener

    private val random = SecureRandom()
    private val closed = AtomicBoolean(false)
    private val writeLock = Any()
    @Volatile private var listener: FreewebTransport.Listener? = null
    @Volatile private var readerThread: Thread? = null

    override fun setListener(l: FreewebTransport.Listener) {
        listener = l
    }

    override fun start() {
        val t = Thread({
            try {
                listener?.onOpen()
                readLoop()
            } catch (e: Throwable) {
                if (!closed.get()) listener?.onError(e)
            } finally {
                closeQuietly()
                listener?.onClosed(1000, "closed")
            }
        }, "freeweb-ws-read")
        t.isDaemon = true
        readerThread = t
        t.start()
    }

    private fun readLoop() {
        val inp = BufferedInputStream(input, 65536)
        while (!closed.get()) {
            val b0 = inp.read()
            if (b0 < 0) break
            val b1 = inp.read()
            if (b1 < 0) break
            val fin = (b0 and 0x80) != 0
            val opcode = b0 and 0x0f
            val masked = (b1 and 0x80) != 0
            var len = (b1 and 0x7f).toLong()
            if (len == 126L) {
                len = ((inp.read() shl 8) or inp.read()).toLong()
            } else if (len == 127L) {
                len = 0
                for (i in 0 until 8) len = (len shl 8) or inp.read().toLong()
            }
            if (len > 8L * 1024 * 1024) throw IllegalStateException("ws frame too large: $len")
            val maskKey = if (masked) ByteArray(4) { inp.read().toByte() } else null
            val payload = ByteArray(len.toInt())
            var read = 0
            while (read < payload.size) {
                val n = inp.read(payload, read, payload.size - read)
                if (n < 0) throw IllegalStateException("ws stream ended")
                read += n
            }
            if (maskKey != null) {
                for (i in payload.indices) payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
            }
            if (fin) {
                when (opcode) {
                    0x1, 0x2 -> listener?.onMessage(payload)
                    0x0 -> listener?.onMessage(payload) // continuation (we treat frame-wise)
                    0x8 -> {
                        // close
                        var code = 1000
                        var reason = ""
                        if (payload.size >= 2) code = ((payload[0].toInt() and 0xff) shl 8) or (payload[1].toInt() and 0xff)
                        if (payload.size > 2) reason = String(payload, 2, payload.size - 2, Charsets.UTF_8)
                        closeWithCode(code, reason)
                        return
                    }
                    0x9 -> sendControl(0xA, payload) // ping -> pong
                    0xA -> { /* pong */ }
                    else -> { /* ignore */ }
                }
            } else {
                // Fragmentation: FUNP sends whole frames so this is rare; treat
                // each fragment as opaque data and let the Noise/length decoder
                // reassemble (Noise messages are length-prefixed).
                listener?.onMessage(payload)
            }
        }
    }

    private fun sendControl(opcode: Int, payload: ByteArray) {
        if (closed.get()) return
        synchronized(writeLock) {
            try {
                val header = ByteArray(2 + 4)
                header[0] = (0x80 or opcode).toByte()
                header[1] = (0x80 or payload.size).toByte()
                random.nextBytes(header)
                // mask key is the last 4 bytes
                val frame = ByteArray(6 + payload.size)
                System.arraycopy(header, 0, frame, 0, 2)
                // generate mask into frame[2..6)
                val mask = ByteArray(4)
                random.nextBytes(mask)
                System.arraycopy(mask, 0, frame, 2, 4)
                for (i in payload.indices) frame[6 + i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                output.write(frame)
                output.flush()
            } catch (e: Throwable) {
                /* ignore control write errors */
            }
        }
    }

    /** Send a binary frame (masked, as required for clients). */
    override fun send(data: ByteArray): Boolean {
        if (closed.get()) return false
        return writeFrame(0x2, data)
    }

    /** FreewebTransport.close(): close with a normal 1000 code. */
    override fun close() {
        closeWithCode(1000, "")
    }

    private fun writeFrame(opcode: Int, data: ByteArray): Boolean {
        synchronized(writeLock) {
            try {
                val mask = ByteArray(4)
                random.nextBytes(mask)
                val header = java.io.ByteArrayOutputStream(data.size + 14)
                header.write(0x80 or opcode)
                val len = data.size
                if (len < 126) {
                    header.write(0x80 or len)
                } else if (len < 65536) {
                    header.write(0x80 or 126)
                    header.write((len ushr 8) and 0xff)
                    header.write(len and 0xff)
                } else {
                    header.write(0x80 or 127)
                    for (i in 7 downTo 0) header.write(((len.toLong() ushr (8 * i)) and 0xff).toInt())
                }
                header.write(mask)
                val head = header.toByteArray()
                output.write(head)
                val masked = ByteArray(data.size)
                for (i in data.indices) masked[i] = (data[i].toInt() xor mask[i % 4].toInt()).toByte()
                output.write(masked)
                output.flush()
                return true
            } catch (e: Throwable) {
                closeQuietly()
                return false
            }
        }
    }

    fun closeWithCode(code: Int, reason: String) {
        if (!closed.compareAndSet(false, true)) return
        try {
            val r = reason.toByteArray(Charsets.UTF_8)
            val payload = ByteArray(2 + r.size)
            payload[0] = ((code ushr 8) and 0xff).toByte()
            payload[1] = (code and 0xff).toByte()
            System.arraycopy(r, 0, payload, 2, r.size)
            synchronized(writeLock) {
                val h = ByteArray(6 + payload.size)
                h[0] = (0x80 or 0x8).toByte()
                h[1] = (0x80 or payload.size).toByte()
                val mask = ByteArray(4)
                random.nextBytes(mask)
                System.arraycopy(mask, 0, h, 2, 4)
                for (i in payload.indices) h[6 + i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                output.write(h)
                output.flush()
            }
        } catch (e: Throwable) {
            /* ignore */
        }
        closeQuietly()
    }

    fun closeQuietly() {
        closed.set(true)
        try {
            socket.close()
        } catch (e: Throwable) {
            /* ignore */
        }
    }

    companion object {
        private const val STD_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

        /** Standard base64 with padding (RFC 4648) for the WS handshake key. */
        private fun stdBase64(data: ByteArray): String {
            val sb = StringBuilder()
            var i = 0
            while (i < data.size) {
                val b0 = data[i].toInt() and 0xff
                val b1 = if (i + 1 < data.size) data[i + 1].toInt() and 0xff else -1
                val b2 = if (i + 2 < data.size) data[i + 2].toInt() and 0xff else -1
                sb.append(STD_B64[b0 ushr 2])
                sb.append(STD_B64[((b0 and 3) shl 4) or (if (b1 >= 0) b1 ushr 4 else 0)])
                if (b1 >= 0) sb.append(STD_B64[((b1 and 15) shl 2) or (if (b2 >= 0) b2 ushr 6 else 0)]) else sb.append('=')
                if (b2 >= 0) sb.append(STD_B64[b2 and 63]) else sb.append('=')
                i += 3
            }
            return sb.toString()
        }

        /** Dial ws://host:port/ (or ws://host:port/path) and finish the HTTP upgrade. */
        fun connect(host: String, port: Int, path: String = "/", timeoutMs: Int = 6000): MiniWebSocket {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.connect(InetSocketAddress(host, port), timeoutMs)
                socket.soTimeout = timeoutMs
                val keyBytes = ByteArray(16)
                SecureRandom().nextBytes(keyBytes)
                val key = stdBase64(keyBytes)
                val req = "GET $path HTTP/1.1\r\n" +
                    "Host: $host:$port\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Key: $key\r\n" +
                    "Sec-WebSocket-Version: 13\r\n\r\n"
                val out = socket.getOutputStream()
                out.write(req.toByteArray(Charsets.US_ASCII))
                out.flush()
                val inp = BufferedInputStream(socket.getInputStream(), 4096)
                val header = StringBuilder()
                var last4 = 0
                while (true) {
                    val b = inp.read()
                    if (b < 0) throw IllegalStateException("ws handshake: connection closed")
                    header.append(b.toChar())
                    last4 = ((last4 shl 8) or b) and 0xffffffff.toInt()
                    if (last4 == 0x0d0a0d0a) break
                    if (header.length > 16384) throw IllegalStateException("ws handshake: header too large")
                }
                val text = header.toString()
                if (!text.startsWith("HTTP/1.1 101") && !text.startsWith("HTTP/1.1 101")) {
                    throw IllegalStateException("ws handshake rejected: " + text.lineSequence().firstOrNull())
                }
                socket.soTimeout = 0
                return MiniWebSocket(socket, inp, out)
            } catch (e: Throwable) {
                try {
                    socket.close()
                } catch (ignored: Throwable) {
                }
                throw e
            }
        }
    }
}
