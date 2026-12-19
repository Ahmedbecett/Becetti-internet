package internet.becetti.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast

/**
 * Main screen: shows the local FUNP node status, the gateway list with live
 * health, and buttons to open the in-app browser (Becetti Web + gateway) and
 * peer management. Framework-only (no AndroidX) so the project can be built
 * without the Android Gradle plugin.
 */
class MainActivity : Activity() {

    private lateinit var settings: Settings
    private lateinit var apiInput: EditText
    private lateinit var statusText: TextView
    private lateinit var connectionState: TextView
    private lateinit var gatewaysText: TextView
    private var polling = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)

        apiInput = findViewById(R.id.apiInput)
        statusText = findViewById(R.id.statusText)
        connectionState = findViewById(R.id.connectionState)
        gatewaysText = findViewById(R.id.gatewaysText)
        apiInput.setText(settings.apiBase)

        findViewById<Button>(R.id.saveApiButton).setOnClickListener {
            val value = apiInput.text.toString().trim()
            if (value.isEmpty()) {
                Toast.makeText(this, "أدخل عنوان API", Toast.LENGTH_SHORT).show()
            } else {
                settings.apiBase = value
                Toast.makeText(this, "تم الحفظ", Toast.LENGTH_SHORT).show()
                refreshOnce()
            }
        }

        findViewById<Button>(R.id.browserButton).setOnClickListener {
            startActivity(Intent(this, BrowserActivity::class.java))
        }
        findViewById<Button>(R.id.peersButton).setOnClickListener {
            startActivity(Intent(this, PeersActivity::class.java))
        }
        findViewById<Button>(R.id.probeButton).setOnClickListener {
            val client = BecettiApi(settings.apiBase)
            gatewaysText.text = "جاري فحص كل البوابات (RTT حقيقي)…"
            Bg.run({ runCatching { client.probeGateways() }.getOrElse { "فشل الفحص: ${it.message}" } }) { line ->
                gatewaysText.text = line
            }
        }
    }

    override fun onResume() {
        super.onResume()
        polling = true
        pollLoop()
    }

    override fun onPause() {
        super.onPause()
        polling = false
    }

    private fun pollLoop() {
        if (!polling) return
        refreshOnce()
        Bg.ui {
            if (!polling) return@ui
            window.decorView.postDelayed({ pollLoop() }, 2500)
        }
    }

    private fun refreshOnce() {
        val base = settings.apiBase
        Bg.run({
            val client = BecettiApi(base)
            val result = runCatching {
                val st = client.status()
                val gws = runCatching { client.gateways().sortedBy { it.cost ?: 1e9 } }.getOrElse { emptyList() }
                StatusSnapshot(st, gws, null)
            }.getOrElse { StatusSnapshot(null, emptyList(), it.message ?: "خطأ") }
            result
        }) { snap ->
            val st = snap.status
            if (st != null) {
                connectionState.text = "متصل بمحرك FUNP المحلي"
                connectionState.setTextColor(0xFF22C55E.toInt())
                val gwText = if (st.gatewayCount == 0) "لا بوابة" else st.gatewayNames.joinToString(", ")
                statusText.text = buildString {
                    appendLine("العقدة: ${st.name} (${st.nodeId.take(8)}…)")
                    appendLine("روابط مباشرة: ${st.linkCount}")
                    appendLine("عقد في الشبكة: ${st.nodeCount}")
                    appendLine("بوابات: ${st.gatewayCount} — $gwText")
                    appendLine("RTT: ${st.rttMs.toInt()} ms")
                    appendLine("حزم مرسلة/مستقبلة: ${st.packetsSent} / ${st.packetsReceived}")
                    appendLine("حزم مُمرّرة: ${st.packetsForwarded}")
                    appendLine("بيانات مرسلة: ${st.bytesSentHuman}")
                    appendLine("أسماء BNS معروفة: ${st.nameCount}")
                    appendLine("اكتشاف LAN: ${if (st.discoveryEnabled) "مفعّل" else "معطّل"}")
                    append("طلبات ناجحة: ${st.requestsOk}")
                }
                gatewaysText.text = if (snap.gateways.isEmpty()) {
                    "لا توجد بوابات معروفة بعد. شغّل «becetti gateway» على جهاز متصل بالإنترنت."
                } else {
                    snap.gateways.joinToString("\n") { g ->
                        val mark = if (g.healthy) "●" else "○"
                        val lat = g.latencyMs?.let { " · ${it} ms" } ?: ""
                        "$mark ${g.name.ifEmpty { g.nodeId.take(8) }} · كلفة ${g.cost?.let { String.format("%.1f", it) } ?: "—"} · تحميل ${g.load}$lat"
                    }
                }
            } else {
                connectionState.text = "تعذّر الاتصال بالمحرك المحلي"
                connectionState.setTextColor(0xFFEF4444.toInt())
                statusText.text = "تأكد من تشغيل:\n  becetti daemon\nعلى الحاسوب، ثم:\n  adb forward tcp:46657 tcp:46657\nأو ضع عنوان العقدة في الحقل أعلاه.\n\n${snap.error ?: ""}"
            }
        }
    }

    private data class StatusSnapshot(val status: NodeStatus?, val gateways: List<GatewayInfo>, val error: String?)
}
