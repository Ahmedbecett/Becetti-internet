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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)

        apiInput = findViewById(R.id.apiInput)
        statusText = findViewById(R.id.statusText)
        connectionState = findViewById(R.id.connectionState)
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
                append("طلبات ناجحة: ${st.requestsOk}")
            }
        } catch (e: Exception) {
            connectionState.text = "تعذّر الاتصال بالمحرك المحلي"
            connectionState.setTextColor(0xFFEF4444.toInt())
            statusText.text = "تأكد من تشغيل:\n  becetti daemon\nعلى الحاسوب، ثم:\n  adb forward tcp:46657 tcp:46657\nأو ضع عنوان العقدة في الحقل أعلاه.\n\n${e.message ?: ""}"
        }
    }
}
