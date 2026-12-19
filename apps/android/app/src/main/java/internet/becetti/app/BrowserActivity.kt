package internet.becetti.app

import android.app.Activity
import android.graphics.BitmapFactory
import android.os.Bundle
import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.ScrollView
import android.widget.TextView

/**
 * In-app browser:
 *   - `name.becetti` (or .freeweb / .bns / a bare label) -> fetched from inside
 *     the mesh through Becetti Web (`web.get`) — no public internet involved.
 *   - `https://…` -> fetched through an authorized exit gateway (`gateway.http`).
 *
 * The page is fetched by the **embedded Kotlin FUNP node** when one is running
 * (VPN user mode or node mode), so the phone needs no external daemon at all;
 * if no embedded node is up, it falls back to a local daemon at the configured
 * API address (`adb forward …`).
 *
 * Link clicks inside a rendered page are intercepted and routed through the
 * same mesh path (never directly from the WebView), so the device does not
 * need its own internet connection for in-mesh pages.
 *
 * JavaScript is disabled in the WebView (security default). Framework-only.
 */
class BrowserActivity : Activity() {

    private lateinit var api: BecettiApi
    private var settings: Settings? = null
    private lateinit var urlInput: EditText
    private lateinit var webView: WebView
    private lateinit var textView: TextView
    private lateinit var imageView: ImageView
    private lateinit var scroll: ScrollView
    private lateinit var statusView: TextView
    private lateinit var titleView: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_browser)
        settings = Settings(this)
        api = BecettiApi(settings!!.apiBase)

        urlInput = findViewById(R.id.urlInput)
        webView = findViewById(R.id.webView)
        textView = findViewById(R.id.textView)
        imageView = findViewById(R.id.imageView)
        scroll = findViewById(R.id.scroll)
        statusView = findViewById(R.id.browserStatus)
        titleView = findViewById(R.id.browserTitle)

        webView.settings.javaScriptEnabled = false
        webView.settings.domStorageEnabled = false
        webView.settings.loadsImagesAutomatically = true
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val next = request?.url?.toString() ?: return false
                // Route every navigation through the FUNP node, never direct.
                Bg.ui { urlInput.setText(next); openUrl(next) }
                return true
            }
        }
        webView.setBackgroundColor(0xFFFFFFFF.toInt())

        findViewById<Button>(R.id.goButton).setOnClickListener { openUrl(urlInput.text.toString().trim()) }

        val start = intent.getStringExtra(EXTRA_URL) ?: "welcome.becetti"
        urlInput.setText(start)
        openUrl(start)

        Bg.run({
            val node = BecettiVpnService.currentNode
            if (node != null) node.nameRecords.keys.sorted().joinToString(" · ")
            else runCatching { api.names().joinToString(" · ") { it.name } }.getOrElse { "" }
        }) { names ->
            if (names.isNotEmpty()) titleView.text = "أسماء داخل الشبكة: $names"
        }
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }

    private fun openUrl(url: String) {
        if (url.isEmpty()) return
        val inMesh = api.isBecettiName(url)
        statusView.text = if (inMesh) "جاري الجلب من الشبكة الداخلية (Becetti Web)…" else "جاري الجلب عبر بوابة الخروج…"
        webView.visibility = WebView.INVISIBLE
        textView.visibility = TextView.GONE
        imageView.visibility = ImageView.GONE
        scroll.visibility = ScrollView.GONE

        val embedded = BecettiVpnService.currentNode
        if (embedded != null) {
            fetchViaEmbeddedNode(embedded, url, inMesh)
            return
        }
        Bg.run(
            work = { api.fetch(url) },
            done = { res ->
                when (res) {
                    is FetchResult.Ok -> render(res, url, inMesh)
                    is FetchResult.Error -> statusView.text = "فشل الجلب: ${res.message}"
                }
            },
            onError = { t -> statusView.text = "خطأ غير متوقع: ${t.message}" },
        )
    }

    /**
     * Fetch through the phone's own embedded FUNP node (no daemon needed):
     *   - Becetti names -> resolve the BNS record, then `web.get` on the host node.
     *   - http(s) URLs  -> `gateway.http` on the best gateway (with failover).
     */
    private fun fetchViaEmbeddedNode(node: FreewebNode, url: String, inMesh: Boolean) {
        val t0 = System.currentTimeMillis()
        if (inMesh) {
            val (name, path) = BecettiNames.parseBecetti(url)
            statusView.text = "جاري البحث عن $name داخل الشبكة…"
            node.resolveName(name, onOk = { rec ->
                if (rec == null) {
                    Bg.ui {
                        statusView.text = "الاسم $name غير معروف في الشبكة بعد (تأكد أن الموقع منشور عبر publishName)."
                    }
                    return@resolveName
                }
                val host = rec["nodeId"].asStr()
                val site = rec["site"].asStr().ifEmpty { name.substringBefore('.') }
                Bg.ui { statusView.text = "جاري الجلب من $name عبر ${host.take(8)}… (Becetti Web)" }
                node.webGet(host, site, path, onOk = { status, ct, bytes ->
                    Bg.ui {
                        render(FetchResult.Ok(status, ct, bytes, host, System.currentTimeMillis() - t0), url, true)
                    }
                }, onErr = { err ->
                    Bg.ui { statusView.text = "فشل الجلب من الشبكة الداخلية: $err" }
                })
            })
            return
        }
        statusView.text = "جاري الجلب عبر بوابة الخروج (المحرك المدمج)…"
        node.fetchHttp(url, onOk = { status, ct, bytes, via, elapsedMs ->
            Bg.ui { render(FetchResult.Ok(status, ct, bytes, via, elapsedMs), url, false) }
        }, onErr = { err ->
            Bg.ui { statusView.text = "فشل الجلب عبر البوابة: $err" }
        })
    }

    private fun render(res: FetchResult.Ok, requested: String, inMesh: Boolean) {
        val via = res.viaNodeId?.take(8)?.plus("…") ?: "—"
        val kb = if (res.bytes.size >= 1024) String.format("%.1f KB", res.bytes.size / 1024.0) else "${res.bytes.size} B"
        statusView.text = "HTTP ${res.status} · $kb · ${res.elapsedMs} ms · ${if (inMesh) "داخل الشبكة" else "عبر $via"}"

        val ct = res.contentType.lowercase()
        when {
            ct.contains("text/html") || ct.contains("application/xhtml") -> {
                val html = String(res.bytes, Charsets.UTF_8)
                // Base URL lets relative links resolve; clicks are still intercepted above.
                val base = if (inMesh) "http://${BecettiNames.parseBecetti(requested).first}/" else requested
                webView.visibility = WebView.VISIBLE
                webView.loadDataWithBaseURL(base, html, "text/html", "utf-8", null)
            }
            ct.contains("image/") -> {
                val bmp = BitmapFactory.decodeByteArray(res.bytes, 0, res.bytes.size)
                if (bmp != null) {
                    imageView.visibility = ImageView.VISIBLE
                    imageView.setImageBitmap(bmp)
                } else {
                    textView.visibility = TextView.VISIBLE
                    scroll.visibility = ScrollView.VISIBLE
                    textView.text = "صورة غير مدعومة لهذا النوع: $ct"
                }
            }
            ct.startsWith("text/") || ct.contains("json") || ct.contains("xml") || ct.contains("javascript") -> {
                textView.visibility = TextView.VISIBLE
                scroll.visibility = ScrollView.VISIBLE
                textView.text = String(res.bytes, Charsets.UTF_8).take(200_000)
            }
            else -> {
                textView.visibility = TextView.VISIBLE
                scroll.visibility = ScrollView.VISIBLE
                textView.text = "نوع المحتوى غير مدعوم للعرض: ${res.contentType} (${res.bytes.size} بايت)\n\n" +
                    Base64.encodeToString(res.bytes.copyOfRange(0, minOf(res.bytes.size, 300)), Base64.NO_WRAP)
            }
        }
    }

    companion object {
        const val EXTRA_URL = "internet.becetti.app.URL"
    }
}
