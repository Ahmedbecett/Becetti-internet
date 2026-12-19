package internet.becetti.app

/**
 * Pure-Kotlin cryptographic primitives for the FREEWEB engine on Android.
 *
 * Deliberately dependency-free (no JCA provider assumptions): the same code
 * runs on API 24 phones and on the JVM used by the host tests.
 *
 *   - SHA-256 (FIPS 180-4)
 *   - HMAC-SHA256 + HKDF (RFC 5869) — mirrors node:crypto hkdfSync('sha256', ikm, salt, info, len)
 *   - ChaCha20-Poly1305 AEAD (RFC 8439) — 96-bit nonce = 4 zero bytes || LE64 counter
 *   - X25519 (RFC 7748)
 *   - Ed25519 (RFC 8032)
 *
 * Every primitive is checked against the RFC test vectors and against the
 * Node.js FUNP core (see apps/android/test/).
 */
import java.math.BigInteger

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

internal fun ByteArray.toHex(): String {
    val sb = StringBuilder(size * 2)
    for (b in this) sb.append(String.format("%02x", b.toInt() and 0xff))
    return sb.toString()
}

internal fun ByteArray.xor(other: ByteArray): ByteArray {
    val out = ByteArray(size)
    for (i in indices) out[i] = (this[i].toInt() xor other[i].toInt()).toByte()
    return out
}

internal fun ba(vararg parts: ByteArray): ByteArray {
    var n = 0
    for (p in parts) n += p.size
    val out = ByteArray(n)
    var off = 0
    for (p in parts) {
        System.arraycopy(p, 0, out, off, p.size)
        off += p.size
    }
    return out
}

internal fun le32(v: Int): ByteArray = byteArrayOf(
    (v and 0xff).toByte(), ((v ushr 8) and 0xff).toByte(),
    ((v ushr 16) and 0xff).toByte(), ((v ushr 24) and 0xff).toByte()
)

internal fun le64(v: Long): ByteArray = ByteArray(8) { i -> ((v ushr (8 * i)) and 0xff).toByte() }

internal fun readLe32(b: ByteArray, off: Int): Int =
    (b[off].toInt() and 0xff) or ((b[off + 1].toInt() and 0xff) shl 8) or
        ((b[off + 2].toInt() and 0xff) shl 16) or ((b[off + 3].toInt() and 0xff) shl 24)

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

private val SHA256_K = intArrayOf(
    0x428a2f98, 0x71374491, 0xb5c0fbcf.toInt(), 0xe9b5dba5.toInt(), 0x3956c25b, 0x59f111f1,
    0x923f82a4.toInt(), 0xab1c5ed5.toInt(), 0xd807aa98.toInt(), 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe.toInt(), 0x9bdc06a7.toInt(), 0xc19bf174.toInt(), 0xe49b69c1.toInt(),
    0xefbe4786.toInt(), 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152.toInt(), 0xa831c66d.toInt(), 0xb00327c8.toInt(), 0xbf597fc7.toInt(), 0xc6e00bf3.toInt(),
    0xd5a79147.toInt(), 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e.toInt(), 0x92722c85.toInt(), 0xa2bfe8a1.toInt(), 0xa81a664b.toInt(),
    0xc24b8b70.toInt(), 0xc76c51a3.toInt(), 0xd192e819.toInt(), 0xd6990624.toInt(), 0xf40e3585.toInt(),
    0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
    0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814.toInt(), 0x8cc70208.toInt(), 0x90befffa.toInt(),
    0xa4506ceb.toInt(), 0xbef9a3f7.toInt(), 0xc67178f2.toInt()
)

internal fun sha256(data: ByteArray): ByteArray {
    val h = intArrayOf(
        0x6a09e667, 0xbb67ae85.toInt(), 0x3c6ef372, 0xa54ff53a.toInt(),
        0x510e527f, 0x9b05688c.toInt(), 0x1f83d9ab, 0x5be0cd19
    )
    val bitLen = data.size.toLong() * 8
    val padLen = ((56 - (data.size + 1) % 64) + 64) % 64
    val msg = ByteArray(data.size + 1 + padLen + 8)
    System.arraycopy(data, 0, msg, 0, data.size)
    msg[data.size] = 0x80.toByte()
    for (i in 0 until 8) msg[msg.size - 1 - i] = ((bitLen ushr (8 * i)) and 0xff).toByte()

    val w = IntArray(64)
    var off = 0
    while (off < msg.size) {
        for (i in 0 until 16) {
            w[i] = (msg[off + i * 4].toInt() and 0xff shl 24) or
                (msg[off + i * 4 + 1].toInt() and 0xff shl 16) or
                (msg[off + i * 4 + 2].toInt() and 0xff shl 8) or
                (msg[off + i * 4 + 3].toInt() and 0xff)
        }
        for (i in 16 until 64) {
            val s0 = w[i - 15].rotateRight(7) xor w[i - 15].rotateRight(18) xor (w[i - 15] ushr 3)
            val s1 = w[i - 2].rotateRight(17) xor w[i - 2].rotateRight(19) xor (w[i - 2] ushr 10)
            w[i] = w[i - 16] + s0 + w[i - 7] + s1
        }
        var a = h[0]; var b = h[1]; var c = h[2]; var d = h[3]
        var e = h[4]; var f = h[5]; var g = h[6]; var hh = h[7]
        for (i in 0 until 64) {
            val S1 = e.rotateRight(6) xor e.rotateRight(11) xor e.rotateRight(25)
            val ch = (e and f) xor (e.inv() and g)
            val temp1 = hh + S1 + ch + SHA256_K[i] + w[i]
            val S0 = a.rotateRight(2) xor a.rotateRight(13) xor a.rotateRight(22)
            val maj = (a and b) xor (a and c) xor (b and c)
            val temp2 = S0 + maj
            hh = g; g = f; f = e; e = d + temp1
            d = c; c = b; b = a; a = temp1 + temp2
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d
        h[4] += e; h[5] += f; h[6] += g; h[7] += hh
        off += 64
    }
    val out = ByteArray(32)
    for (i in 0 until 8) {
        out[i * 4] = (h[i] ushr 24).toByte()
        out[i * 4 + 1] = (h[i] ushr 16).toByte()
        out[i * 4 + 2] = (h[i] ushr 8).toByte()
        out[i * 4 + 3] = h[i].toByte()
    }
    return out
}

// ---------------------------------------------------------------------------
// SHA-512 (used by Ed25519 per RFC 8032)
// ---------------------------------------------------------------------------

private val SHA512_K = longArrayOf(
    0x428a2f98d728ae22UL.toLong(), 0x7137449123ef65cdUL.toLong(), 0xb5c0fbcfec4d3b2fUL.toLong(), 0xe9b5dba58189dbbcUL.toLong(),
    0x3956c25bf348b538UL.toLong(), 0x59f111f1b605d019UL.toLong(), 0x923f82a4af194f9bUL.toLong(), 0xab1c5ed5da6d8118UL.toLong(),
    0xd807aa98a3030242UL.toLong(), 0x12835b0145706fbeUL.toLong(), 0x243185be4ee4b28cUL.toLong(), 0x550c7dc3d5ffb4e2UL.toLong(),
    0x72be5d74f27b896fUL.toLong(), 0x80deb1fe3b1696b1UL.toLong(), 0x9bdc06a725c71235UL.toLong(), 0xc19bf174cf692694UL.toLong(),
    0xe49b69c19ef14ad2UL.toLong(), 0xefbe4786384f25e3UL.toLong(), 0x0fc19dc68b8cd5b5UL.toLong(), 0x240ca1cc77ac9c65UL.toLong(),
    0x2de92c6f592b0275UL.toLong(), 0x4a7484aa6ea6e483UL.toLong(), 0x5cb0a9dcbd41fbd4UL.toLong(), 0x76f988da831153b5UL.toLong(),
    0x983e5152ee66dfabUL.toLong(), 0xa831c66d2db43210UL.toLong(), 0xb00327c898fb213fUL.toLong(), 0xbf597fc7beef0ee4UL.toLong(),
    0xc6e00bf33da88fc2UL.toLong(), 0xd5a79147930aa725UL.toLong(), 0x06ca6351e003826fUL.toLong(), 0x142929670a0e6e70UL.toLong(),
    0x27b70a8546d22ffcUL.toLong(), 0x2e1b21385c26c926UL.toLong(), 0x4d2c6dfc5ac42aedUL.toLong(), 0x53380d139d95b3dfUL.toLong(),
    0x650a73548baf63deUL.toLong(), 0x766a0abb3c77b2a8UL.toLong(), 0x81c2c92e47edaee6UL.toLong(), 0x92722c851482353bUL.toLong(),
    0xa2bfe8a14cf10364UL.toLong(), 0xa81a664bbc423001UL.toLong(), 0xc24b8b70d0f89791UL.toLong(), 0xc76c51a30654be30UL.toLong(),
    0xd192e819d6ef5218UL.toLong(), 0xd69906245565a910UL.toLong(), 0xf40e35855771202aUL.toLong(), 0x106aa07032bbd1b8UL.toLong(),
    0x19a4c116b8d2d0c8UL.toLong(), 0x1e376c085141ab53UL.toLong(), 0x2748774cdf8eeb99UL.toLong(), 0x34b0bcb5e19b48a8UL.toLong(),
    0x391c0cb3c5c95a63UL.toLong(), 0x4ed8aa4ae3418acbUL.toLong(), 0x5b9cca4f7763e373UL.toLong(), 0x682e6ff3d6b2b8a3UL.toLong(),
    0x748f82ee5defb2fcUL.toLong(), 0x78a5636f43172f60UL.toLong(), 0x84c87814a1f0ab72UL.toLong(), 0x8cc702081a6439ecUL.toLong(),
    0x90befffa23631e28UL.toLong(), 0xa4506cebde82bde9UL.toLong(), 0xbef9a3f7b2c67915UL.toLong(), 0xc67178f2e372532bUL.toLong(),
    0xca273eceea26619cUL.toLong(), 0xd186b8c721c0c207UL.toLong(), 0xeada7dd6cde0eb1eUL.toLong(), 0xf57d4f7fee6ed178UL.toLong(),
    0x06f067aa72176fbaUL.toLong(), 0x0a637dc5a2c898a6UL.toLong(), 0x113f9804bef90daeUL.toLong(), 0x1b710b35131c471bUL.toLong(),
    0x28db77f523047d84UL.toLong(), 0x32caab7b40c72493UL.toLong(), 0x3c9ebe0a15c9bebcUL.toLong(), 0x431d67c49c100d4cUL.toLong(),
    0x4cc5d4becb3e42b6UL.toLong(), 0x597f299cfc657e2aUL.toLong(), 0x5fcb6fab3ad6faecUL.toLong(), 0x6c44198c4a475817UL.toLong()
)

internal fun sha512(data: ByteArray): ByteArray {
    val h = longArrayOf(
        0x6a09e667f3bcc908UL.toLong(), 0xbb67ae8584caa73bUL.toLong(), 0x3c6ef372fe94f82bUL.toLong(), 0xa54ff53a5f1d36f1UL.toLong(),
        0x510e527fade682d1UL.toLong(), 0x9b05688c2b3e6c1fUL.toLong(), 0x1f83d9abfb41bd6bUL.toLong(), 0x5be0cd19137e2179UL.toLong()
    )
    val bitLen = data.size.toLong() * 8
    val padLen = ((112 - (data.size + 1) % 128) + 128) % 128
    val msg = ByteArray(data.size + 1 + padLen + 16)
    System.arraycopy(data, 0, msg, 0, data.size)
    msg[data.size] = 0x80.toByte()
    for (i in 0 until 8) msg[msg.size - 1 - i] = ((bitLen ushr (8 * i)) and 0xff).toByte()

    val w = LongArray(80)
    var off = 0
    while (off < msg.size) {
        for (i in 0 until 16) {
            var v = 0L
            for (j in 0 until 8) v = (v shl 8) or (msg[off + i * 8 + j].toLong() and 0xff)
            w[i] = v
        }
        for (i in 16 until 80) {
            val s0 = w[i - 15].rotateRight(1) xor w[i - 15].rotateRight(8) xor (w[i - 15] ushr 7)
            val s1 = w[i - 2].rotateRight(19) xor w[i - 2].rotateRight(61) xor (w[i - 2] ushr 6)
            w[i] = w[i - 16] + s0 + w[i - 7] + s1
        }
        var a = h[0]; var b = h[1]; var c = h[2]; var d = h[3]
        var e = h[4]; var f = h[5]; var g = h[6]; var hh = h[7]
        for (i in 0 until 80) {
            val S1 = e.rotateRight(14) xor e.rotateRight(18) xor e.rotateRight(41)
            val ch = (e and f) xor (e.inv() and g)
            val temp1 = hh + S1 + ch + SHA512_K[i] + w[i]
            val S0 = a.rotateRight(28) xor a.rotateRight(34) xor a.rotateRight(39)
            val maj = (a and b) xor (a and c) xor (b and c)
            val temp2 = S0 + maj
            hh = g; g = f; f = e; e = d + temp1
            d = c; c = b; b = a; a = temp1 + temp2
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d
        h[4] += e; h[5] += f; h[6] += g; h[7] += hh
        off += 128
    }
    val out = ByteArray(64)
    for (i in 0 until 8) {
        for (j in 0 until 8) out[i * 8 + j] = (h[i] ushr (56 - 8 * j)).toByte()
    }
    return out
}

internal fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
    var k = if (key.size > 64) sha256(key) else key
    if (k.size < 64) k = k.copyOf(64)
    val ipad = ByteArray(64) { i -> (k[i].toInt() xor 0x36).toByte() }
    val opad = ByteArray(64) { i -> (k[i].toInt() xor 0x5c).toByte() }
    return sha256(ba(opad, sha256(ba(ipad, data))))
}

/** HKDF-SHA256 (RFC 5869) — argument order matches Node's crypto.hkdfSync(digest, ikm, salt, info, len). */
internal fun hkdf(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    val prk = hmacSha256(if (salt.isEmpty()) ByteArray(32) else salt, ikm)
    val out = ByteArray(length)
    var t = ByteArray(0)
    var pos = 0
    var counter = 1
    while (pos < length) {
        t = hmacSha256(prk, ba(t, info, byteArrayOf(counter.toByte())))
        val n = minOf(t.size, length - pos)
        System.arraycopy(t, 0, out, pos, n)
        pos += n
        counter++
    }
    return out
}

// ---------------------------------------------------------------------------
// ChaCha20-Poly1305 (RFC 8439)
// ---------------------------------------------------------------------------

private fun quarterRound(s: IntArray, a: Int, b: Int, c: Int, d: Int) {
    s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(16)
    s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(12)
    s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(8)
    s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(7)
}

private val SIGMA = intArrayOf(0x61707865, 0x3320646e, 0x79622d32, 0x6b206574)

private fun chachaBlock(key: ByteArray, counter: Int, nonce: ByteArray): ByteArray {
    val st = IntArray(16)
    st[0] = SIGMA[0]; st[1] = SIGMA[1]; st[2] = SIGMA[2]; st[3] = SIGMA[3]
    for (i in 0 until 8) st[4 + i] = readLe32(key, i * 4)
    st[12] = counter
    st[13] = readLe32(nonce, 0)
    st[14] = readLe32(nonce, 4)
    st[15] = readLe32(nonce, 8)
    val x = st.copyOf()
    for (i in 0 until 10) {
        quarterRound(x, 0, 4, 8, 12); quarterRound(x, 1, 5, 9, 13)
        quarterRound(x, 2, 6, 10, 14); quarterRound(x, 3, 7, 11, 15)
        quarterRound(x, 0, 5, 10, 15); quarterRound(x, 1, 6, 11, 12)
        quarterRound(x, 2, 7, 8, 13); quarterRound(x, 3, 4, 9, 14)
    }
    val out = ByteArray(64)
    for (i in 0 until 16) {
        val v = x[i] + st[i]
        out[i * 4] = v.toByte()
        out[i * 4 + 1] = (v ushr 8).toByte()
        out[i * 4 + 2] = (v ushr 16).toByte()
        out[i * 4 + 3] = (v ushr 24).toByte()
    }
    return out
}

internal fun chacha20(key: ByteArray, counter: Int, nonce: ByteArray, data: ByteArray): ByteArray {
    require(key.size == 32) { "chacha20: key must be 32 bytes" }
    require(nonce.size == 12) { "chacha20: nonce must be 12 bytes" }
    val out = ByteArray(data.size)
    var ctr = counter
    var off = 0
    while (off < data.size) {
        val ks = chachaBlock(key, ctr, nonce)
        val n = minOf(64, data.size - off)
        for (i in 0 until n) out[off + i] = (data[off + i].toInt() xor ks[i].toInt()).toByte()
        off += n
        ctr++
    }
    return out
}

private fun poly1305(key: ByteArray, data: ByteArray): ByteArray {
    val r = key.copyOfRange(0, 16).copyOf()
    r[3] = (r[3].toInt() and 15).toByte()
    r[7] = (r[7].toInt() and 15).toByte()
    r[11] = (r[11].toInt() and 15).toByte()
    r[15] = (r[15].toInt() and 15).toByte()
    r[4] = (r[4].toInt() and 252).toByte()
    r[8] = (r[8].toInt() and 252).toByte()
    r[12] = (r[12].toInt() and 252).toByte()

    val rBig = BigInteger(1, r.reversedArray())
    val sBig = BigInteger(1, key.copyOfRange(16, 32).reversedArray())
    val p = BigInteger.ONE.shiftLeft(130).subtract(BigInteger.valueOf(5))
    var acc = BigInteger.ZERO
    var off = 0
    while (off < data.size) {
        val n = minOf(16, data.size - off)
        val block = ByteArray(n + 1)
        System.arraycopy(data, off, block, 0, n)
        block[n] = 1
        val num = BigInteger(1, block.reversedArray())
        acc = acc.add(num).multiply(rBig).mod(p)
        off += 16
    }
    acc = acc.add(sBig)
    val out = ByteArray(16)
    val le = acc.toByteArray()
    // take the low 16 bytes little-endian
    for (i in 0 until 16) {
        val idx = le.size - 1 - i
        out[i] = if (idx >= 0) le[idx] else 0
    }
    return out
}

private fun poly1305KeyGen(key: ByteArray, nonce: ByteArray): ByteArray =
    chachaBlock(key, 0, nonce).copyOfRange(0, 32)

private fun aeadMacData(aad: ByteArray, ciphertext: ByteArray): ByteArray {
    val padAad = (16 - aad.size % 16) % 16
    val padCt = (16 - ciphertext.size % 16) % 16
    return ba(
        aad, ByteArray(padAad), ciphertext, ByteArray(padCt),
        le64(aad.size.toLong()), le64(ciphertext.size.toLong())
    )
}

internal fun aeadEncrypt(key: ByteArray, nonce12: ByteArray, plaintext: ByteArray, aad: ByteArray = ByteArray(0)): ByteArray {
    val polyKey = poly1305KeyGen(key, nonce12)
    val ciphertext = chacha20(key, 1, nonce12, plaintext)
    val tag = poly1305(polyKey, aeadMacData(aad, ciphertext))
    return ba(ciphertext, tag)
}

internal fun aeadDecrypt(key: ByteArray, nonce12: ByteArray, ciphertext: ByteArray, aad: ByteArray = ByteArray(0)): ByteArray {
    require(ciphertext.size >= 16) { "aead: ciphertext too short" }
    val body = ciphertext.copyOfRange(0, ciphertext.size - 16)
    val tag = ciphertext.copyOfRange(ciphertext.size - 16, ciphertext.size)
    val polyKey = poly1305KeyGen(key, nonce12)
    val calc = poly1305(polyKey, aeadMacData(aad, body))
    var diff = 0
    for (i in 0 until 16) diff = diff or (tag[i].toInt() xor calc[i].toInt())
    if (diff != 0) throw SecurityException("aead: authentication failed")
    return chacha20(key, 1, nonce12, body)
}

/** Noise nonce: 4 zero bytes || LE64 counter. */
internal fun noiseNonce(n: Long): ByteArray {
    val nonce = ByteArray(12)
    System.arraycopy(le64(n), 0, nonce, 4, 8)
    return nonce
}

// ---------------------------------------------------------------------------
// X25519 (RFC 7748)
// ---------------------------------------------------------------------------

private val P25519 = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
private val A24 = BigInteger.valueOf(121665)
private val TWO_255_19_MINUS_2 = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(21))

private fun leToBig(b: ByteArray): BigInteger = BigInteger(1, b.reversedArray())
private fun bigToLe32(v: BigInteger): ByteArray {
    val raw = v.mod(BigInteger.ONE.shiftLeft(256)).toByteArray()
    val out = ByteArray(32)
    for (i in 0 until 32) {
        val idx = raw.size - 1 - i
        out[i] = if (idx >= 0) raw[idx] else 0
    }
    return out
}

private fun modp(v: BigInteger): BigInteger {
    var r = v.mod(P25519)
    if (r.signum() < 0) r = r.add(P25519)
    return r
}

private fun modpInv(v: BigInteger): BigInteger = modp(v).modInverse(P25519)

internal fun x25519Clamp(k: ByteArray): ByteArray {
    val c = k.copyOf()
    c[0] = (c[0].toInt() and 248).toByte()
    c[31] = ((c[31].toInt() and 127) or 64).toByte()
    return c
}

private fun decodeU(u: ByteArray): BigInteger {
    val c = u.copyOf()
    c[31] = (c[31].toInt() and 127).toByte()
    return modp(leToBig(c))
}

private fun encodeU(u: BigInteger): ByteArray = bigToLe32(modp(u))

internal fun x25519(scalar: ByteArray, u: ByteArray): ByteArray {
    val k = x25519Clamp(scalar)
    val kBig = leToBig(k)
    val x1 = decodeU(u)
    var x2 = BigInteger.ONE
    var z2 = BigInteger.ZERO
    var x3 = x1
    var z3 = BigInteger.ONE
    var swap = false
    for (t in 254 downTo 0) {
        val kt = kBig.testBit(t)
        swap = swap xor kt
        if (swap) {
            val tx = x2; x2 = x3; x3 = tx
            val tz = z2; z2 = z3; z3 = tz
        }
        swap = kt
        val A = modp(x2.add(z2))
        val AA = modp(A.multiply(A))
        val B = modp(x2.subtract(z2))
        val BB = modp(B.multiply(B))
        val E = modp(AA.subtract(BB))
        val C = modp(x3.add(z3))
        val D = modp(x3.subtract(z3))
        val DA = modp(D.multiply(A))
        val CB = modp(C.multiply(B))
        val tmp1 = modp(DA.add(CB))
        x3 = modp(tmp1.multiply(tmp1))
        val tmp2 = modp(DA.subtract(CB))
        z3 = modp(x1.multiply(tmp2).multiply(tmp2))
        x2 = modp(AA.multiply(BB))
        z2 = modp(E.multiply(modp(A24.multiply(E).add(AA))))
    }
    if (swap) {
        val tx = x2; x2 = x3; x3 = tx
        val tz = z2; z2 = z3; z3 = tz
    }
    z2 = modp(z2)
    if (z2.signum() == 0) return ByteArray(32)
    val res = modp(x2.multiply(modpInv(z2)))
    return encodeU(res)
}

internal fun x25519Base(scalar: ByteArray): ByteArray {
    val base = ByteArray(32)
    base[0] = 9
    return x25519(scalar, base)
}

/** 32-byte scalar for X25519 derived from arbitrary seed bytes (same as RFC 8032 secret expansion prefix clamp). */
internal fun seedToX25519Scalar(seed: ByteArray): ByteArray = x25519Clamp(sha256(seed))

// ---------------------------------------------------------------------------
// Ed25519 (RFC 8032)
// ---------------------------------------------------------------------------

private val L_ORDER = BigInteger.ONE.shiftLeft(252).add(BigInteger("27742317777372353535851937790883648493"))

private class EdPoint(val X: BigInteger, val Y: BigInteger, val Z: BigInteger, val T: BigInteger)

private val ED_D_REAL: BigInteger = run {
    val num = modp(BigInteger.valueOf(-121665))
    val den = modp(BigInteger.valueOf(121666))
    modp(num.multiply(den.modInverse(P25519)))
}
private val ED_D2: BigInteger = modp(ED_D_REAL.multiply(BigInteger.TWO))

private val ED_BASE_X: BigInteger = BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202")
private val ED_BASE_Y: BigInteger = BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960")

private fun edPointAdd(p: EdPoint, q: EdPoint): EdPoint {
    val a = modp(p.Y.subtract(p.X).multiply(q.Y.subtract(q.X)))
    val b = modp(p.Y.add(p.X).multiply(q.Y.add(q.X)))
    val c = modp(p.T.multiply(ED_D2).multiply(q.T))
    val d = modp(p.Z.multiply(BigInteger.TWO).multiply(q.Z))
    val e = modp(b.subtract(a))
    val f = modp(d.subtract(c))
    val g = modp(d.add(c))
    val h = modp(b.add(a))
    return EdPoint(modp(e.multiply(f)), modp(g.multiply(h)), modp(f.multiply(g)), modp(e.multiply(h)))
}

private fun edPointDouble(p: EdPoint): EdPoint {
    val a = modp(p.X.multiply(p.X))
    val b = modp(p.Y.multiply(p.Y))
    val c = modp(BigInteger.TWO.multiply(p.Z.multiply(p.Z)))
    val h = modp(a.add(b))
    val e = modp(h.subtract(modp(p.X.add(p.Y).let { it.multiply(it) })))
    val g = modp(a.subtract(b))
    val f = modp(c.add(g))
    return EdPoint(modp(e.multiply(f)), modp(g.multiply(h)), modp(f.multiply(g)), modp(e.multiply(h)))
}

private fun edScalarMult(p: EdPoint, k: BigInteger): EdPoint {
    var result = EdPoint(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO)
    var base = p
    var n = k
    while (n.signum() > 0) {
        if (n.testBit(0)) result = edPointAdd(result, base)
        base = edPointDouble(base)
        n = n.shiftRight(1)
    }
    return result
}

private fun edEncodePoint(p: EdPoint): ByteArray {
    val zInv = modpInv(p.Z)
    val x = modp(p.X.multiply(zInv))
    val y = modp(p.Y.multiply(zInv))
    val out = bigToLe32(y)
    if (x.testBit(0)) out[31] = (out[31].toInt() or 128).toByte()
    return out
}

private fun edDecodePoint(b: ByteArray): EdPoint {
    val yBytes = b.copyOf()
    val sign = (yBytes[31].toInt() ushr 7) and 1
    yBytes[31] = (yBytes[31].toInt() and 127).toByte()
    val y = modp(leToBig(yBytes))
    val y2 = modp(y.multiply(y))
    val x2 = modp(modp(y2.subtract(BigInteger.ONE)).multiply(modp(ED_D_REAL.multiply(y2).add(BigInteger.ONE)).modInverse(P25519)))
    var x = modPow(x2, P25519.add(BigInteger.valueOf(3)).shiftRight(3))
    if (modp(x.multiply(x).subtract(x2)).signum() != 0) {
        x = modp(x.multiply(modPow(BigInteger.TWO, P25519.subtract(BigInteger.ONE).shiftRight(2))))
    }
    if (modp(x.multiply(x).subtract(x2)).signum() != 0) throw SecurityException("ed25519: invalid point")
    if (x.testBit(0) != (sign == 1)) x = modp(P25519.subtract(x))
    return EdPoint(x, y, BigInteger.ONE, modp(x.multiply(y)))
}

private fun modPow(base: BigInteger, exp: BigInteger): BigInteger = base.modPow(exp, P25519)

private val ED_BASE = EdPoint(ED_BASE_X, ED_BASE_Y, BigInteger.ONE, modp(ED_BASE_X.multiply(ED_BASE_Y)))

internal fun ed25519PublicFromSeed(seed: ByteArray): ByteArray {
    require(seed.size == 32) { "ed25519: seed must be 32 bytes" }
    val h = sha512(seed)
    val a = h.copyOfRange(0, 32).let { x25519Clamp(it) }
    val aBig = leToBig(a)
    return edEncodePoint(edScalarMult(ED_BASE, aBig))
}

internal fun ed25519Sign(seed: ByteArray, message: ByteArray): ByteArray {
    require(seed.size == 32) { "ed25519: seed must be 32 bytes" }
    val h = sha512(seed)
    val a = x25519Clamp(h.copyOfRange(0, 32))
    val pub = edEncodePoint(edScalarMult(ED_BASE, leToBig(a)))
    val prefix = h.copyOfRange(32, 64)
    val r = modp(leToBig(sha256(ba(prefix, message))).mod(L_ORDER))
    val R = edEncodePoint(edScalarMult(ED_BASE, r))
    val k = modp(leToBig(sha512(ba(R, pub, message))).mod(L_ORDER))
    val aBig = leToBig(a)
    val s = r.add(k.multiply(aBig)).mod(L_ORDER)
    return ba(R, bigToLe32(s))
}

internal fun ed25519Verify(pub: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
    if (pub.size != 32 || signature.size != 64) return false
    return try {
        val R = edDecodePoint(signature.copyOfRange(0, 32))
        val s = leToBig(signature.copyOfRange(32, 64))
        if (s >= L_ORDER) return false
        val A = edDecodePoint(pub)
        val k = modp(leToBig(sha512(ba(signature.copyOfRange(0, 32), pub, message))).mod(L_ORDER))
        val lhs = edScalarMult(ED_BASE, s)
        val rhs = edPointAdd(R, edScalarMult(A, k))
        edEncodePoint(lhs).contentEquals(edEncodePoint(rhs))
    } catch (t: Throwable) {
        false
    }
}
