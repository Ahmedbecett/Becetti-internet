package internet.becetti.app

import android.content.Context
import android.preference.PreferenceManager

/**
 * Persists the gateway directory text in SharedPreferences, so the same
 * portable list ("name | host:port | note") works on any phone and survives
 * restarts.
 */
class DirectoryStore(context: Context) {

    private val prefs = PreferenceManager.getDefaultSharedPreferences(context)

    fun raw(): String = prefs.getString(KEY_RAW, "") ?: ""

    fun setRaw(text: String) {
        prefs.edit().putString(KEY_RAW, text).apply()
    }

    fun load(): List<GatewayDirectory.Entry> {
        val text = raw()
        val t = text.trimStart()
        if (t.startsWith("{") || t.startsWith("[")) {
            val fromJson = GatewayDirectory.parseJson(text)
            if (fromJson.isNotEmpty()) return fromJson
        }
        return GatewayDirectory.parse(text).entries
    }

    fun save(entries: List<GatewayDirectory.Entry>) {
        setRaw(GatewayDirectory.format(entries))
    }

    fun clear() {
        prefs.edit().remove(KEY_RAW).apply()
    }

    companion object {
        private const val KEY_RAW = "freeweb_directory_v1"
    }
}
