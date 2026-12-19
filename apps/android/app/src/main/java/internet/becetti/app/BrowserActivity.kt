package internet.becetti.app

import android.graphics.BitmapFactory
import android.os.Bundle
import android.util.Base64
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * Minimal in-app browser that fetches pages *through the mesh gateway*
 * (/api/fetch on the local FUNP daemon) and renders them in a WebView.
 *
 * Web-only search engines are NOT bundled; the app opens pages by URL only.
 */
class BrowserActivity : AppCompatActivity() {

    private lateinit var api: BecettiApi
    private lateinit var urlInput: EditText
    private lateinit var webView: WebView
    private lateinit var textView: TextView
    private lateinit var imageView: ImageView
    private lateinit var scroll: ScrollView
    private lateinit var statusView: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_browser)
        api = BecettiApi(Settings(this).apiBase)

        urlInput = findViewById(R.id.urlInput)
        webView = findViewById(R.id.webView)
        textView = findViewById(R.id.textView)
        imageView = findViewById(R.id.imageView)
        scroll = findViewById(R.id.scroll)
        statusView = findViewById(R.id.browserStatus)

        webView.settings.javaScriptEnabled = false // security: sandboxed, no JS by default
        webView.settings.domStorageEnabled = false
        webView.webViewClient = WebViewClient()
        webView.setBackgroundColor(0xFFFFFFFF.toInt())

        findViewById<Button>(R.id.goButton).setOnClickListener { openUrl() }
        urlInput.setText("welcome.becetti")

        // Show the known BNS names as a hint line under the address bar so the
        // user can tap a name instead of typing it.
        lifecycleScope.launch {
            try {
                val names = api.names()
                if (names.isNotEmpty()) {
                    statusView.text = "أسماء داخل الشبكة: " + names.joinToString(" · ") { it.name }
                }
            } catch (_: Exception) {
            }
        }
    }

    private fun openUrl() {
        val url = urlInput.text.toString().trim()
        if (url.isEmpty()) return
        // Becetti names (a.becetti / a.freeweb / a.bns / bare label) are fetched
        // from inside the mesh (Becetti Web); http(s) URLs go through a gateway.
        val lower = url.lowercase()
        val host = lower.removePrefix("becetti://").substringBefore('/')
        val looksLikeName = lower.startsWith("becetti://") ||
            (!lower.startsWith("http://") && !lower.startsWith("https://") &&
                (!host.contains('.') || host.endsWith(".becetti") || host.endsWith(".freeweb") || host.endsWith(".bns")))
        statusView.text = if (looksLikeName) "جاري الجلب من الشبكة الداخلية (Becetti Web)…" else "جاري الجلب عبر الشبكة…"
        webView.visibility = WebView.INVISIBLE
        textView.visibility = TextView.GONE
        imageView.visibility = ImageView.GONE
        scroll.visibility = ScrollView.GONE

        lifecycleScope.launch {
            when (val res = api.fetch(urlInput.text.toString().trim())) {
                is FetchResult.Ok -> render(res)
                is FetchResult.Error -> statusView.text = "فشل: ${res.message}"
            }
        }
    }

    private fun render(res: FetchResult.Ok) {
        val via = res.viaNodeId?.take(8)?.plus("…") ?: "—"
        statusView.text = "HTTP ${res.status} · ${res.bytes.size / 1024} KB · ${res.elapsedMs} ms · عبر البوابة $via"
        val ct = res.contentType.lowercase()
        when {
            ct.contains("text/html") -> {
                val html = String(res.bytes, Charsets.UTF_8)
                webView.visibility = WebView.VISIBLE
                webView.loadDataWithBaseURL(urlInput.text.toString(), html, "text/html", "utf-8", null)
            }
            ct.contains("image/") -> {
                val bmp = BitmapFactory.decodeByteArray(res.bytes, 0, res.bytes.size)
                if (bmp != null) {
                    imageView.visibility = ImageView.VISIBLE
                    imageView.setImageBitmap(bmp)
                } else {
                    textView.visibility = TextView.VISIBLE
                    textView.text = "صورة غير مدعومة"
                }
            }
            ct.startsWith("text/") || ct.contains("json") || ct.contains("xml") -> {
                textView.visibility = TextView.VISIBLE
                scroll.visibility = ScrollView.VISIBLE
                textView.text = String(res.bytes, Charsets.UTF_8).take(200_000)
            }
            else -> {
                textView.visibility = TextView.VISIBLE
                scroll.visibility = ScrollView.VISIBLE
                textView.text = "نوع المحتوى غير مدعوم للعرض: ${res.contentType} (${res.bytes.size} بايت)\n" +
                    Base64.encodeToString(res.bytes, Base64.NO_WRAP).take(200)
            }
        }
    }
}
