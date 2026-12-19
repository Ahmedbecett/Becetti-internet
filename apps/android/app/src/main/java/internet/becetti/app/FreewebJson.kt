package internet.becetti.app

/**
 * Tiny dependency-free JSON + base64url helpers for the FREEWEB engine.
 *
 * Values decode to: Map<String, Any?> (LinkedHashMap), List<Any?>, String,
 * Long, Double, Boolean, null.
 *
 * `canonicalJson` matches identity.mjs#canonicalJSON bit-for-bit (sorted keys,
 * no whitespace, integers without a trailing `.0`) because FUNP signatures are
 * computed over that exact string.
 */

private const val B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

internal object B64u {
    fun enc(data: ByteArray): String {
        val sb = StringBuilder((data.size * 4 + 2) / 3)
        var i = 0
        while (i + 3 <= data.size) {
            val n = ((data[i].toInt() and 0xff) shl 16) or ((data[i + 1].toInt() and 0xff) shl 8) or (data[i + 2].toInt() and 0xff)
            sb.append(B64_ALPHABET[(n ushr 18) and 63])
            sb.append(B64_ALPHABET[(n ushr 12) and 63])
            sb.append(B64_ALPHABET[(n ushr 6) and 63])
            sb.append(B64_ALPHABET[n and 63])
            i += 3
        }
        val rem = data.size - i
        if (rem == 1) {
            val n = (data[i].toInt() and 0xff) shl 16
            sb.append(B64_ALPHABET[(n ushr 18) and 63])
            sb.append(B64_ALPHABET[(n ushr 12) and 63])
        } else if (rem == 2) {
            val n = ((data[i].toInt() and 0xff) shl 16) or ((data[i + 1].toInt() and 0xff) shl 8)
            sb.append(B64_ALPHABET[(n ushr 18) and 63])
            sb.append(B64_ALPHABET[(n ushr 12) and 63])
            sb.append(B64_ALPHABET[(n ushr 6) and 63])
        }
        return sb.toString()
    }

    fun dec(s: String): ByteArray {
        val clean = s.trim().replace("+", "-").replace("/", "_").trimEnd('=')
        val out = java.io.ByteArrayOutputStream(clean.length * 3 / 4)
        var buffer = 0
        var bits = 0
        for (ch in clean) {
            val v = B64_ALPHABET.indexOf(ch)
            if (v < 0) throw IllegalArgumentException("bad base64url character: $ch")
            buffer = (buffer shl 6) or v
            bits += 6
            if (bits >= 8) {
                bits -= 8
                out.write((buffer ushr bits) and 0xff)
            }
        }
        return out.toByteArray()
    }
}

internal class JsonParseException(message: String) : Exception(message)

internal object Json {
    fun parse(text: String): Any? {
        val p = Parser(text)
        val v = p.value()
        p.skipWs()
        if (!p.atEnd()) throw JsonParseException("trailing data at ${p.pos}")
        return v
    }

    fun stringify(v: Any?): String {
        val sb = StringBuilder()
        write(v, sb, false)
        return sb.toString()
    }

    fun canonical(v: Any?): String {
        val sb = StringBuilder()
        write(v, sb, true)
        return sb.toString()
    }

    private fun write(v: Any?, sb: StringBuilder, canonical: Boolean) {
        when (v) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (v) "true" else "false")
            is String -> writeString(v, sb)
            is Int -> sb.append(v.toString())
            is Long -> sb.append(v.toString())
            is Short -> sb.append(v.toString())
            is Byte -> sb.append(v.toString())
            is Float -> writeNumber(v.toDouble(), sb)
            is Double -> writeNumber(v, sb)
            is java.math.BigInteger -> sb.append(v.toString())
            is ByteArray -> writeString(B64u.enc(v), sb)
            is Map<*, *> -> {
                sb.append('{')
                val entries = v.entries  // Node's canonicalJSON keeps null; only undefined/missing keys are omitted
                val ordered = if (canonical) entries.sortedBy { it.key.toString() } else entries
                var first = true
                for (e in ordered) {
                    if (!first) sb.append(',')
                    first = false
                    writeString(e.key.toString(), sb)
                    sb.append(':')
                    write(e.value, sb, canonical)
                }
                sb.append('}')
            }
            is List<*> -> {
                sb.append('[')
                var first = true
                for (item in v) {
                    if (!first) sb.append(',')
                    first = false
                    write(item, sb, canonical)
                }
                sb.append(']')
            }
            is Array<*> -> write(v.toList(), sb, canonical)
            else -> writeString(v.toString(), sb)
        }
    }

    private fun writeNumber(d: Double, sb: StringBuilder) {
        if (d.isNaN() || d.isInfinite()) {
            sb.append("null")
            return
        }
        // JSON.stringify prints integral doubles without a decimal point.
        if (d == Math.floor(d) && Math.abs(d) < 9.007199254740992E15) {
            sb.append(d.toLong().toString())
        } else {
            sb.append(d.toString())
        }
    }

    private fun writeString(s: String, sb: StringBuilder) {
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                else -> if (ch.code < 0x20) sb.append(String.format("\\u%04x", ch.code)) else sb.append(ch)
            }
        }
        sb.append('"')
    }

    private class Parser(val s: String) {
        var pos = 0
        fun atEnd(): Boolean = pos >= s.length
        fun skipWs() {
            while (pos < s.length) {
                val c = s[pos]
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') pos++ else break
            }
        }

        fun value(): Any? {
            skipWs()
            if (atEnd()) throw JsonParseException("unexpected end of input")
            return when (val c = s[pos]) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", null)
                '-', in '0'..'9' -> num()
                else -> throw JsonParseException("unexpected character '$c' at $pos")
            }
        }

        private fun lit(word: String, v: Any?): Any? {
            if (s.startsWith(word, pos)) {
                pos += word.length
                return v
            }
            throw JsonParseException("expected $word at $pos")
        }

        private fun obj(): Map<String, Any?> {
            val out = LinkedHashMap<String, Any?>()
            pos++ // {
            skipWs()
            if (pos < s.length && s[pos] == '}') {
                pos++
                return out
            }
            while (true) {
                skipWs()
                if (pos >= s.length || s[pos] != '"') throw JsonParseException("expected key at $pos")
                val k = str()
                skipWs()
                if (pos >= s.length || s[pos] != ':') throw JsonParseException("expected ':' at $pos")
                pos++
                out[k] = value()
                skipWs()
                if (pos >= s.length) throw JsonParseException("unterminated object")
                when (s[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return out
                    }
                    else -> throw JsonParseException("expected ',' or '}' at $pos")
                }
            }
        }

        private fun arr(): List<Any?> {
            val out = ArrayList<Any?>()
            pos++ // [
            skipWs()
            if (pos < s.length && s[pos] == ']') {
                pos++
                return out
            }
            while (true) {
                out.add(value())
                skipWs()
                if (pos >= s.length) throw JsonParseException("unterminated array")
                when (s[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return out
                    }
                    else -> throw JsonParseException("expected ',' or ']' at $pos")
                }
            }
        }

        private fun str(): String {
            val sb = StringBuilder()
            pos++ // opening quote
            while (pos < s.length) {
                val c = s[pos++]
                when {
                    c == '"' -> return sb.toString()
                    c == '\\' -> {
                        if (pos >= s.length) throw JsonParseException("bad escape")
                        when (val e = s[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'u' -> {
                                if (pos + 4 > s.length) throw JsonParseException("bad \\u escape")
                                sb.append(s.substring(pos, pos + 4).toInt(16).toChar())
                                pos += 4
                            }
                            else -> throw JsonParseException("bad escape \\$e")
                        }
                    }
                    else -> sb.append(c)
                }
            }
            throw JsonParseException("unterminated string")
        }

        private fun num(): Any {
            val start = pos
            if (s[pos] == '-') pos++
            while (pos < s.length && s[pos] in '0'..'9') pos++
            var isFloat = false
            if (pos < s.length && s[pos] == '.') {
                isFloat = true
                pos++
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            if (pos < s.length && (s[pos] == 'e' || s[pos] == 'E')) {
                isFloat = true
                pos++
                if (pos < s.length && (s[pos] == '+' || s[pos] == '-')) pos++
                while (pos < s.length && s[pos] in '0'..'9') pos++
            }
            val text = s.substring(start, pos)
            return if (isFloat) text.toDouble() else (text.toLongOrNull() ?: text.toDouble())
        }
    }
}

// Convenience accessors for decoded JSON maps.
internal fun Any?.asObj(): Map<String, Any?> = (this as? Map<*, *>)?.entries?.associate { it.key.toString() to it.value } ?: emptyMap()
internal fun Any?.asList(): List<Any?> = (this as? List<*>) ?: emptyList()
internal fun Any?.asStr(): String = (this as? String) ?: ""
internal fun Any?.asNum(): Long = when (this) {
    is Long -> this
    is Int -> this.toLong()
    is Double -> this.toLong()
    is Number -> this.toLong()
    is String -> this.toLongOrNull() ?: 0L
    else -> 0L
}
internal fun Any?.asDouble(): Double = when (this) {
    is Double -> this
    is Number -> this.toDouble()
    is String -> this.toDoubleOrNull() ?: 0.0
    else -> 0.0
}
internal fun Any?.asBool(): Boolean = this == true || this == "true"
