package internet.becetti.app

/**
 * FREEWEB station auto-switch.
 *
 * "Internet from around the world" means a phone should not be stuck on one
 * station: the directory holds many authorised gateways, and when the current
 * link drops (`link_down`) we try the others, in order, until one answers.
 *
 * This class is pure Kotlin (no Android imports) so the exact same logic is
 * exercised by the JVM interop tests (`apps/android/test/`), with a fake dialer.
 */
class StationSwitcher(
    private val dialer: (GatewayDirectory.Entry, (Boolean) -> Unit) -> Unit,
    private val maxAttemptsPerEntry: Int = 1,
) {
    interface Listener {
        fun onAttempt(entry: GatewayDirectory.Entry, attempt: Int, total: Int)
        fun onConnected(entry: GatewayDirectory.Entry)
        fun onExhausted(tried: List<GatewayDirectory.Entry>)
    }

    @Volatile private var entries: List<GatewayDirectory.Entry> = emptyList()
    @Volatile private var current: GatewayDirectory.Entry? = null
    @Volatile private var generation = 0
    @Volatile var switching: Boolean = false
        private set

    fun setEntries(list: List<GatewayDirectory.Entry>) {
        entries = list.toList()
    }

    fun currentEntry(): GatewayDirectory.Entry? = current

    /** Try the current entry, then every other one, once each until one connects. */
    fun connect(listener: Listener) {
        val list = entries
        if (list.isEmpty()) {
            listener.onExhausted(emptyList())
            return
        }
        val gen = ++generation
        switching = true
        val tried = ArrayList<GatewayDirectory.Entry>()
        val total = list.size * maxAttemptsPerEntry

        fun tryIndex(i: Int) {
            if (gen != generation) return // superseded by a manual connect/disconnect
            if (i >= list.size) {
                switching = false
                listener.onExhausted(tried)
                return
            }
            val e = list[i]
            tried.add(e)
            listener.onAttempt(e, tried.size, total)
            var done = false
            dialer(e, { ok ->
                if (done) return@dialer
                done = true
                if (gen != generation) return@dialer
                if (ok) {
                    switching = false
                    current = e
                    listener.onConnected(e)
                } else {
                    tryIndex(i + 1)
                }
            })
        }
        tryIndex(0)
    }

    /** Called when the link to the station we are using drops. Returns true if a switch started. */
    fun onLinkDown(listener: Listener): Boolean {
        val list = entries
        if (list.isEmpty()) return false
        val cur = current
        // Start after the failed entry so the rest of the world is tried first.
        val rotated = if (cur == null) list else {
            val idx = list.indexOfFirst { it.key == cur.key }
            if (idx < 0) list else list.drop(idx + 1) + list.take(idx)
        }
        entries = rotated // keep the order so the next switch moves on again
        connect(listener)
        return true
    }

    fun cancel() {
        generation++
        switching = false
    }
}
