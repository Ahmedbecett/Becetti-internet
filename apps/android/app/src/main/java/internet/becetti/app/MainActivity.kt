package internet.becetti.app

import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var settings: Settings
    private var api: BecettiApi? = null
    private var pollJob: Job? = null

    private lateinit var apiInput: EditText
    private lateinit var statusText: TextView
    private lateinit var connectionState: TextView
    private lateinit var gatewaysText: TextView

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
                api = BecettiApi(settings.apiBase)
                Toast.makeText(this, "تم الحفظ", Toast.LENGTH_SHORT).show()
                restartPolling()
            }
        }

        findViewById<Button>(R.id.browserButton).setOnClickListener {
            startActivity(Intent(this, BrowserActivity::class.java))
        }
        findViewById<Button>(R.id.peersButton).setOnClickListener {
            startActivity(Intent(this, PeersActivity::class.java))
        }
        findViewById<Button>(R.id.probeButton).setOnClickListener {
            val client = api ?: return@setOnClickListener
            gatewaysText.text = "جاري فحص كل البوابات (RTT حقيقي)…"
            lifecycleScope.launch {
                try {
                    gatewaysText.text = client.probeGateways()
                } catch (e: Exception) {
                    gatewaysText.text = "فشل الفحص: ${e.message}"
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        api = BecettiApi(settings.apiBase)
        restartPolling()
    }

    override fun onPause() {
        super.onPause()
        pollJob?.cancel()
    }

    private fun restartPolling() {
        pollJob?.cancel()
        val client = api ?: return
        pollJob = lifecycleScope.launch {
            while (isActive) {
                refreshOnce(client)
                delay(2500)
            }
        }
    }

    private suspend fun refreshOnce(client: BecettiApi) {
        try {
            val st = client.status()
            connectionState.text = "متصل بمحرك FUNP المحلي"
            connectionState.setTextColor(0xFF22C55E.toInt())
            try {
                val gws = client.gateways().sortedBy { it.cost ?: 1e9 }
                gatewaysText.text = if (gws.isEmpty()) {
                    "لا توجد بوابات معروفة بعد. شغّل «becetti gateway» على جهاز متصل بالإنترنت."
                } else {
                    gws.joinToString("\n") { g ->
                        val mark = if (g.healthy) "●" else "○"
                        val lat = g.latencyMs?.let { " · ${it} ms" } ?: ""
                        "$mark ${g.name.ifEmpty { g.nodeId.take(8) }} · كلفة ${g.cost?.let { String.format("%.1f", it) } ?: "—"} · تحميل ${g.load}$lat"
                    }
                }
            } catch (_: Exception) {
            }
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
        } catch (e: Exception) {
            connectionState.text = "تعذّر الاتصال بالمحرك المحلي"
            connectionState.setTextColor(0xFFEF4444.toInt())
            statusText.text = "تأكد من تشغيل:\n  becetti daemon\nعلى الحاسوب، ثم:\n  adb forward tcp:46657 tcp:46657\nأو ضع عنوان العقدة في الحقل أعلاه.\n\n${e.message ?: ""}"
        }
    }
}
