package internet.becetti.app

/**
 * Noise_XX_25519_ChaChaPoly_SHA256 (revision 34) in pure Kotlin.
 *
 * Byte-for-byte compatible with packages/funp-core/src/noise.mjs:
 *   XX:  -> e   /  <- e, ee, s, es  /  -> s, se
 *   messages are 2-byte big-endian length-prefixed; payloads are encrypted and
 *   hashed as in the spec. CipherState nonces are 4 zero bytes || LE64 counter.
 */
internal class NoiseException(message: String) : Exception(message)

internal class CipherState(var k: ByteArray? = null) {
    var n: Long = 0

    fun hasKey(): Boolean = k != null

    fun initializeKey(key: ByteArray) {
        k = key
        n = 0
    }

    fun encryptWithAd(plaintext: ByteArray): ByteArray {
        val key = k ?: return plaintext.copyOf()
        if (n >= Long.MAX_VALUE) throw NoiseException("nonce overflow")
        val out = aeadEncrypt(key, noiseNonce(n), plaintext)
        n++
        return out
    }

    fun decryptWithAd(ciphertext: ByteArray): ByteArray {
        val key = k ?: return ciphertext.copyOf()
        if (n >= Long.MAX_VALUE) throw NoiseException("nonce overflow")
        val out = try {
            aeadDecrypt(key, noiseNonce(n), ciphertext)
        } catch (e: SecurityException) {
            throw NoiseException("aead authentication failed")
        }
        n++
        return out
    }
}

internal class SymmetricState(protocolName: String) {
    var h: ByteArray
    var ck: ByteArray
    val cs = CipherState()

    init {
        val name = protocolName.toByteArray(Charsets.US_ASCII)
        h = if (name.size <= 32) name.copyOf(32) else sha256(name)
        ck = h.copyOf()
    }

    fun mixKey(inputKeyMaterial: ByteArray) {
        val out = hkdf(inputKeyMaterial, ck, "Noise".toByteArray(Charsets.UTF_8), 64)
        ck = out.copyOfRange(0, 32)
        cs.initializeKey(out.copyOfRange(32, 64))
    }

    fun mixHash(data: ByteArray) {
        h = sha256(ba(h, data))
    }

    fun mixKeyAndHash(inputKeyMaterial: ByteArray) {
        val out = hkdf(inputKeyMaterial, ck, "Noise".toByteArray(Charsets.UTF_8), 96)
        ck = out.copyOfRange(0, 32)
        mixHash(out.copyOfRange(32, 64))
        cs.initializeKey(out.copyOfRange(64, 96))
    }

    fun encryptAndHash(plaintext: ByteArray): ByteArray {
        val ct = cs.encryptWithAd(plaintext)
        mixHash(ct)
        return ct
    }

    fun decryptAndHash(ciphertext: ByteArray): ByteArray {
        val pt = cs.decryptWithAd(ciphertext)
        mixHash(ciphertext)
        return pt
    }

    fun split(): Pair<ByteArray, ByteArray> {
        val out = hkdf(ByteArray(32), ck, "Noise".toByteArray(Charsets.UTF_8), 64)
        return Pair(out.copyOfRange(0, 32), out.copyOfRange(32, 64))
    }
}

internal class KeyPairX(val priv: ByteArray, val pub: ByteArray)

/** Noise XX handshake state. */
internal class NoiseHandshake(
    val initiator: Boolean,
    private val s: KeyPairX,
    val e: KeyPairX = genX25519(),
    var rs: ByteArray? = null,
    prologue: ByteArray = ByteArray(0)
) {
    internal val ss = SymmetricState("Noise_XX_25519_ChaChaPoly_SHA256")
    private val patterns = listOf(
        listOf("e"),
        listOf("e", "ee", "s", "es"),
        listOf("s", "se")
    )
    var msgIndex = 0
        private set
    var re: ByteArray? = null
    var complete = false
        private set

    init {
        ss.mixHash(prologue)
    }

    private fun isWriteTurn(): Boolean = if (initiator) msgIndex % 2 == 0 else msgIndex % 2 == 1

    fun getRemoteStatic(): ByteArray? = rs

    private fun writeToken(tok: String, out: MutableList<ByteArray>) {
        when (tok) {
            "e" -> {
                out.add(e.pub)
                ss.mixHash(e.pub)
            }
            "s" -> out.add(ss.encryptAndHash(s.pub))
            "ee" -> ss.mixKey(x25519(e.priv, re!!))
            "es" -> if (initiator) ss.mixKey(x25519(e.priv, rs!!)) else ss.mixKey(x25519(s.priv, re!!))
            "se" -> if (initiator) ss.mixKey(x25519(s.priv, re!!)) else ss.mixKey(x25519(e.priv, rs!!))
            else -> throw NoiseException("unknown token $tok")
        }
    }

    private fun readToken(tok: String, buf: ByteArray, offset: Int): Int {
        var off = offset
        when (tok) {
            "e" -> {
                if (buf.size - off < 32) throw NoiseException("truncated ephemeral key")
                re = buf.copyOfRange(off, off + 32)
                ss.mixHash(re!!)
                off += 32
            }
            "s" -> {
                val len = if (ss.cs.hasKey()) 32 + 16 else 32
                if (buf.size - off < len) throw NoiseException("truncated static key")
                val dec = ss.decryptAndHash(buf.copyOfRange(off, off + len))
                if (dec.size != 32) throw NoiseException("bad static key length")
                rs = dec
                off += len
            }
            "ee" -> ss.mixKey(x25519(e.priv, re!!))
            "es" -> if (initiator) ss.mixKey(x25519(e.priv, rs!!)) else ss.mixKey(x25519(s.priv, re!!))
            "se" -> if (initiator) ss.mixKey(x25519(s.priv, re!!)) else ss.mixKey(x25519(e.priv, rs!!))
            else -> throw NoiseException("unknown token $tok")
        }
        return off
    }

    private fun maybeComplete() {
        if (msgIndex >= patterns.size) complete = true
    }

    /** Write the next handshake message, 2-byte big-endian length-prefixed. */
    fun writeMessage(payload: ByteArray = ByteArray(0)): ByteArray {
        if (complete) throw NoiseException("handshake already complete")
        if (msgIndex >= patterns.size) throw NoiseException("no more messages to write")
        val out = ArrayList<ByteArray>()
        for (tok in patterns[msgIndex]) writeToken(tok, out)
        out.add(ss.encryptAndHash(payload))
        val body = ba(*out.toTypedArray())
        if (body.size > 65535) throw NoiseException("handshake message too large")
        val framed = ByteArray(2 + body.size)
        framed[0] = ((body.size ushr 8) and 0xff).toByte()
        framed[1] = (body.size and 0xff).toByte()
        System.arraycopy(body, 0, framed, 2, body.size)
        msgIndex++
        maybeComplete()
        return framed
    }

    /** Read the next length-prefixed handshake message; returns the payload. */
    fun readMessage(message: ByteArray): ByteArray {
        if (complete) throw NoiseException("handshake already complete")
        if (msgIndex >= patterns.size) throw NoiseException("no more messages to read")
        if (isWriteTurn()) throw NoiseException("not our turn to read in handshake")
        if (message.size < 2) throw NoiseException("truncated handshake message")
        val len = ((message[0].toInt() and 0xff) shl 8) or (message[1].toInt() and 0xff)
        if (message.size < 2 + len) throw NoiseException("truncated handshake message")
        val body = message.copyOfRange(2, 2 + len)
        var offset = 0
        for (tok in patterns[msgIndex]) offset = readToken(tok, body, offset)
        val payload = ss.decryptAndHash(body.copyOfRange(offset, body.size))
        msgIndex++
        maybeComplete()
        return payload
    }

    companion object {
        fun genX25519(): KeyPairX {
            val priv = ByteArray(32)
            java.security.SecureRandom().nextBytes(priv)
            return KeyPairX(priv, x25519Base(priv))
        }

        /**
         * Static X25519 key pair derived from the Ed25519 identity seed exactly
         * as identity.mjs#Identity.fromSeed does:
         *   xPriv = SHA-256(seed || "becetti-x25519-v1")
         */
        fun x25519FromSeed(seed: ByteArray): KeyPairX {
            val xPriv = sha256(ba(seed, "becetti-x25519-v1".toByteArray(Charsets.UTF_8)))
            return KeyPairX(xPriv, x25519Base(xPriv))
        }
    }
}

/** Split result of a completed */
internal class NoiseTransport(val tx: CipherState, val rx: CipherState, val handshakeHash: ByteArray)

internal fun NoiseHandshake.split(): NoiseTransport {
    if (!complete) throw NoiseException("handshake not complete")
    val (k1, k2) = ss.split()
    val c1 = CipherState(k1)
    val c2 = CipherState(k2)
    return if (initiator) NoiseTransport(c1, c2, ss.h.copyOf()) else NoiseTransport(c2, c1, ss.h.copyOf())
}

// ---------------------------------------------------------------------------
// Ed25519 identity (seed file, nodeId, signing)
// ---------------------------------------------------------------------------

internal class FreewebIdentity(val seed: ByteArray, val label: String = "") {
    val edPub: ByteArray = ed25519PublicFromSeed(seed)
    val nodeId: String = B64u.enc(edPub)
    val x25519: KeyPairX = NoiseHandshake.x25519FromSeed(seed)

    fun sign(data: ByteArray): ByteArray = ed25519Sign(seed, data)
    fun verify(data: ByteArray, sig: ByteArray): Boolean = ed25519Verify(edPub, data, sig)

    fun toJson(): String = Json.stringify(
        linkedMapOf(
            "version" to 1,
            "label" to label,
            "nodeId" to nodeId,
            "edPriv" to B64u.enc(seed),
            "edPub" to B64u.enc(edPub),
            "x25519Priv" to B64u.enc(x25519.priv),
            "x25519Pub" to B64u.enc(x25519.pub)
        )
    )

    companion object {
        fun generate(label: String = ""): FreewebIdentity {
            val seed = ByteArray(32)
            java.security.SecureRandom().nextBytes(seed)
            return FreewebIdentity(seed, label)
        }

        fun fromStorage(text: String): FreewebIdentity {
            val obj = Json.parse(text).asObj()
            val seed = B64u.dec(obj["edPriv"].asStr())
            val id = FreewebIdentity(seed, obj["label"].asStr())
            val storedPub = obj["edPub"].asStr()
            if (storedPub.isNotEmpty() && storedPub != id.nodeId) throw NoiseException("identity corrupted: edPub mismatch")
            return id
        }
    }
}

/** FUNP link-layer frame codec (mirrors frame.mjs). */
internal object FrameCodec {
    const val FRAME_MAGIC_0 = 0x46
    const val FRAME_MAGIC_1 = 0x55
    const val FRAME_MAGIC_2 = 0x4e
    const val FRAME_MAGIC_3 = 0x50
    const val HEADER_SIZE = 13
    const val PROTOCOL_VERSION = 1
    const val MAX_PAYLOAD = 1024 * 1024

    const val TYPE_PING = 0x01
    const val TYPE_PONG = 0x02
    const val TYPE_DATA = 0x03
    const val TYPE_CLOSE = 0x04
    const val TYPE_TOPO = 0x05

    const val FLAG_GZIP = 0x01

    fun encodeFrame(type: Int, payload: ByteArray?): ByteArray {
        val body = payload ?: ByteArray(0)
        if (body.size > MAX_PAYLOAD) throw NoiseException("frame payload too large")
        val header = ByteArray(HEADER_SIZE)
        header[0] = FRAME_MAGIC_0.toByte()
        header[1] = FRAME_MAGIC_1.toByte()
        header[2] = FRAME_MAGIC_2.toByte()
        header[3] = FRAME_MAGIC_3.toByte()
        header[4] = PROTOCOL_VERSION.toByte()
        header[5] = (type and 0xff).toByte()
        header[6] = 0
        header[9] = ((body.size ushr 24) and 0xff).toByte()
        header[10] = ((body.size ushr 16) and 0xff).toByte()
        header[11] = ((body.size ushr 8) and 0xff).toByte()
        header[12] = (body.size and 0xff).toByte()
        return ba(header, body)
    }

    /** Incremental decoder. */
    class Decoder {
        private var buffer = ByteArray(0)

        fun push(chunk: ByteArray): List<Frame> {
            buffer = if (buffer.isEmpty()) chunk else ba(buffer, chunk)
            val out = ArrayList<Frame>()
            while (true) {
                if (buffer.size < HEADER_SIZE) break
                if (buffer[0] != FRAME_MAGIC_0.toByte() || buffer[1] != FRAME_MAGIC_1.toByte() ||
                    buffer[2] != FRAME_MAGIC_2.toByte() || buffer[3] != FRAME_MAGIC_3.toByte()
                ) throw NoiseException("bad frame magic")
                if ((buffer[4].toInt() and 0xff) != PROTOCOL_VERSION) throw NoiseException("unsupported frame version")
                val type = buffer[5].toInt() and 0xff
                val flags = buffer[6].toInt() and 0xff
                val len = ((buffer[9].toInt() and 0xff) shl 24) or ((buffer[10].toInt() and 0xff) shl 16) or
                    ((buffer[11].toInt() and 0xff) shl 8) or (buffer[12].toInt() and 0xff)
                if (len > MAX_PAYLOAD) throw NoiseException("frame too large")
                if (buffer.size < HEADER_SIZE + len) break
                var payload = buffer.copyOfRange(HEADER_SIZE, HEADER_SIZE + len)
                buffer = buffer.copyOfRange(HEADER_SIZE + len, buffer.size)
                if ((flags and FLAG_GZIP) != 0) {
                    // Node's SecureLink.sendData gzips DATA frames > 256 bytes.
                    val gz = java.util.zip.GZIPInputStream(java.io.ByteArrayInputStream(payload))
                    payload = gz.readBytes()
                }
                out.add(Frame(type, flags, payload))
            }
            return out
        }
    }

    class Frame(val type: Int, val flags: Int, val payload: ByteArray)
}

/** Binding signature: Ed25519("FUNP-BIND-v1" || 0x00 || x25519Pub || nodeId). */
internal fun makeBinding(id: FreewebIdentity): Map<String, Any?> {
    val msg = ba("FUNP-BIND-v1".toByteArray(Charsets.UTF_8), byteArrayOf(0), id.x25519.pub, id.nodeId.toByteArray(Charsets.UTF_8))
    return linkedMapOf(
        "v" to 1,
        "nodeId" to id.nodeId,
        "x25519" to B64u.enc(id.x25519.pub),
        "sig" to B64u.enc(id.sign(msg))
    )
}

internal fun verifyBinding(binding: Map<String, Any?>, remoteX25519Pub: ByteArray, expectedNodeId: String?): Pair<Boolean, String> {
    val nodeId = binding["nodeId"].asStr()
    val sig = binding["sig"].asStr()
    val xpubStr = binding["x25519"].asStr()
    if (nodeId.isEmpty() || sig.isEmpty()) return Pair(false, "malformed binding")
    if (expectedNodeId != null && nodeId != expectedNodeId) return Pair(false, "nodeId mismatch")
    val xpub = try {
        B64u.dec(xpubStr)
    } catch (e: Exception) {
        return Pair(false, "bad x25519 encoding")
    }
    if (!xpub.contentEquals(remoteX25519Pub)) return Pair(false, "x25519 key does not match handshake")
    val msg = ba("FUNP-BIND-v1".toByteArray(Charsets.UTF_8), byteArrayOf(0), remoteX25519Pub, nodeId.toByteArray(Charsets.UTF_8))
    val ok = ed25519Verify(B64u.dec(nodeId), msg, B64u.dec(sig))
    if (!ok) return Pair(false, "bad binding signature")
    return Pair(true, nodeId)
}
