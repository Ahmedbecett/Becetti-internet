package internet.becetti.app

import java.io.BufferedInputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean

/**
 * FUNP link transport abstraction (mirrors `network.mjs`'s socket-like surface).
 *
 * Two implementations ship in the app:
 *   - [MiniWebSocket]  — RFC 6455 WebSocket (ordinary stations/relays).
 *   - [LineTransport]  — length-prefixed TCP lines (satellite modems: a
 *     VSAT/LEO terminal's serial→TCP bridge, Iridium/Thuraya adapter, DVB-S2
 *     return channel shim). No HTTP upgrade and no per-frame masking, which
 *     saves a round trip and airtime on a metered satellite link.
 */
internal interface FreewebTransport {
    interface Listener {
        fun onOpen()
        fun onMessage(data: ByteArray)
        fun onClosed(code: Int, reason: String)
        fun onError(err: Throwable)
    }

    fun setListener(l: Listener)
    fun start()
    fun send(data: ByteArray): Boolean
    fun close()
}

internal object FunpTransportKind {
    const val WS = "ws"
    const val LINE = "line"
}

/**
 * Length-prefixed TCP line transport for satellite links.
 * Wire format per message: 4-byte big-endian length + payload
 * (identical to `packages/funp-core/src/frame.mjs#encodeLP`).
 */
internal class LineTransport private constructor(
    private val socket: Socket,
    private val input: BufferedInputStream,
    private val output: OutputStream,
) : FreewebTransport {

    private val closed = AtomicBoolean(false)
    private val writeLock = Any()
    @Volatile private var listener: FreewebTransport.Listener? = null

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
        }, "freeweb-line-read")
        t.isDaemon = true
        t.start()
    }

    private fun readLoop() {
        val inp = input
        while (!closed.get()) {
            val len = readLen(inp) ?: break
            if (len <= 0) continue
            if (len > 8L * 1024 * 1024) throw IllegalStateException("line message too large: $len")
            val payload = ByteArray(len.toInt())
            var read = 0
            while (read < payload.size) {
                val n = inp.read(payload, read, payload.size - read)
                if (n < 0) throw IllegalStateException("line stream ended")
                read += n
            }
            listener?.onMessage(payload)
        }
    }

    private fun readLen(inp: BufferedInputStream): Int? {
        var v = 0L
        for (i in 0 until 4) {
            val b = inp.read()
            if (b < 0) return null
            v = (v shl 8) or b.toLong()
        }
        return v.toInt()
    }

    override fun send(data: ByteArray): Boolean {
        if (closed.get()) return false
        synchronized(writeLock) {
            try {
                val len = data.size
                val head = ByteArray(4)
                head[0] = ((len ushr 24) and 0xff).toByte()
                head[1] = ((len ushr 16) and 0xff).toByte()
                head[2] = ((len ushr 8) and 0xff).toByte()
                head[3] = (len and 0xff).toByte()
                output.write(head)
                output.write(data)
                output.flush()
                return true
            } catch (e: Throwable) {
                closeQuietly()
                return false
            }
        }
    }

    override fun close() {
        closeQuietly()
    }

    private fun closeQuietly() {
        if (closed.compareAndSet(false, true)) {
            try {
                socket.close()
            } catch (e: Throwable) {
                /* ignore */
            }
        }
    }

    companion object {
        /** Connect to a satellite hub's line port and return a ready transport. */
        fun connect(host: String, port: Int, timeoutMs: Int = 6000): LineTransport {
            val socket = Socket()
            try {
                socket.tcpNoDelay = true
                socket.soTimeout = timeoutMs
                socket.connect(InetSocketAddress(host, port), timeoutMs)
                socket.soTimeout = 0
                val inp = BufferedInputStream(socket.getInputStream(), 65536)
                val out = socket.getOutputStream()
                return LineTransport(socket, inp, out)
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
