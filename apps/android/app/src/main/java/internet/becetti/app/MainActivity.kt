package internet.becetti.app

import android.app.Activity
import android.content.Intent
import android.net.VpnService
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast

/**
 * FREEWEB main screen — one app, two modes:
 *
 *   USER MODE  — find a nearby station automatically, open a FREEWEB VPN and
 *                browse normally with no mobile data balance.
 *   NODE MODE  — turn this device into a mesh node (relay) that helps the
 *                network, with its own Ed25519 identity stored on the phone.
 *
 * The legacy daemon API panel (127.0.0.1:46657) stays available for desktop
 * debugging.
 */
class MainActivity : Activity() {

    private lateinit var settings: Settings
    private lateinit var apiInput: EditText
    private lateinit var statusText: TextView
    private lateinit var connectionState: TextView
    private lateinit var gatewaysText: TextView

    // user mode
    private lateinit var vpnStatus: TextView
    private lateinit var vpnStats: TextView
    private lateinit var stationList: TextView
    private lateinit var stationInput: EditText
    private lateinit var directoryInput: EditText
    private lateinit var directoryStatus: TextView
    private var directory: DirectoryStore? = null
    private lateinit var userPanel: LinearLayout
    private lateinit var nodePanel: LinearLayout

    // node mode
    private lateinit var nodeStatus: TextView
    private lateinit var nodeInfo: TextView
    private lateinit var nodePeerInput: EditText

    private var mode = "user"
    private var satProfile = FreewebNode.PROFILE_NORMAL
    private var transportKind = FunpTransportKind.WS
    private lateinit var satButton: Button
    private lateinit var transportButton: Button
    private var scanner: StationScanner? = null
    private var node: FreewebNode? = null
    private var nodeIdentity: FreewebIdentity? = null
    private var selectedStation: StationScanner.Station? = null

    private var polling = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)

        apiInput = findViewById(R.id.apiInput)
        statusText = findViewById(R.id.statusText)
        connectionState = findViewById(R.id.connectionState)
        gatewaysText = findViewById(R.id.gatewaysText)
        vpnStatus = findViewById(R.id.vpnStatus)
        vpnStats = findViewById(R.id.vpnStats)
        stationList = findViewById(R.id.stationList)
        stationInput = findViewById(R.id.stationInput)
        directoryInput = findViewById(R.id.directoryInput)
        directoryStatus = findViewById(R.id.directoryStatus)
        directory = DirectoryStore(this)
        directoryInput.setText(directory?.raw() ?: "")
        updateDirectoryStatus()
        userPanel = findViewById(R.id.userPanel)
        nodePanel = findViewById(R.id.nodePanel)
        nodeStatus = findViewById(R.id.nodeStatus)
        nodeInfo = findViewById(R.id.nodeInfo)
        nodePeerInput = findViewById(R.id.nodePeerInput)
        apiInput.setText(settings.apiBase)

        // ---- link options: satellite profile + transport ----
        satButton = findViewById(R.id.satButton)
        transportButton = findViewById(R.id.transportButton)
        satButton.setOnClickListener {
            satProfile = when (satProfile) {
                FreewebNode.PROFILE_NORMAL -> FreewebNode.PROFILE_GEO
                FreewebNode.PROFILE_GEO -> FreewebNode.PROFILE_LEO
                else -> FreewebNode.PROFILE_NORMAL
            }
            satButton.text = when (satProfile) {
                FreewebNode.PROFILE_GEO -> "قمر صناعي: GEO ‏(600ms)"
                FreewebNode.PROFILE_LEO -> "قمر صناعي: LEO ‏(40ms)"
                else -> "قمر صناعي: عادي"
            }
        }
        transportButton.setOnClickListener {
            transportKind = if (transportKind == FunpTransportKind.WS) FunpTransportKind.LINE else FunpTransportKind.WS
            transportButton.text = if (transportKind == FunpTransportKind.LINE) "الوصلة: Line (قمر)" else "الوصلة: WebSocket"
        }

        // ---- mode switch ----
        findViewById<Button>(R.id.modeUserButton).setOnClickListener { setMode("user") }
        findViewById<Button>(R.id.modeNodeButton).setOnClickListener { setMode("node") }
        setMode("user")

        // ---- user mode: VPN ----
        findViewById<Button>(R.id.vpnButton).setOnClickListener { toggleVpn() }
        findViewById<Button>(R.id.useStationButton).setOnClickListener {
            val text = stationInput.text.toString().trim()
            if (text.isEmpty()) {
                Toast.makeText(this, "أدخل عنوان المحطة host:46656", Toast.LENGTH_SHORT).show()
            } else {
                val hp = text.split(":")
                selectedStation = StationScanner.Station("manual", "manual", hp[0], hp.getOrNull(1)?.toIntOrNull() ?: 46656)
                vpnStatus.text = "المحطة المختارة: ${hp[0]}:${hp.getOrNull(1) ?: 46656} — اضغط «تشغيل VPN»"
                vpnStatus.setTextColor(0xFF22C55E.toInt())
            }
        }
        findViewById<Button>(R.id.scanButton).setOnClickListener { startScanning() }

        // ---- gateway directory ("internet from around the world") ----
        findViewById<Button>(R.id.directorySaveButton).setOnClickListener {
            val text = directoryInput.text.toString()
            directory?.setRaw(text)
            val parsed = GatewayDirectory.parse(text)
            updateDirectoryStatus()
            Toast.makeText(this, "تم حفظ الدليل (${parsed.entries.size} عنوان)", Toast.LENGTH_SHORT).show()
        }
        findViewById<Button>(R.id.directoryFetchButton).setOnClickListener { fetchDirectoryFromStation() }

        // ---- node mode ----
        findViewById<Button>(R.id.nodeStartButton).setOnClickListener { startNodeMode() }
        findViewById<Button>(R.id.nodeConnectButton).setOnClickListener {
            val text = nodePeerInput.text.toString().trim()
            if (text.isEmpty()) {
                Toast.makeText(this, "أدخل عنوان peer host:46656", Toast.LENGTH_SHORT).show()
            } else {
                val hp = text.split(":")
                connectNode(hp[0], hp.getOrNull(1)?.toIntOrNull() ?: 46656)
            }
        }

        // ---- legacy daemon API panel ----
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
    }

    private fun setMode(m: String) {
        mode = m
        userPanel.visibility = if (m == "user") View.VISIBLE else View.GONE
        nodePanel.visibility = if (m == "node") View.VISIBLE else View.GONE
        if (m == "user") {
            startScanning()
        } else {
            stopScanning()
            if (nodeIdentity == null) loadIdentityInfo()
        }
    }

    // -----------------------------------------------------------------------
    // USER MODE: station discovery + VPN
    // -----------------------------------------------------------------------

    private fun updateDirectoryStatus() {
        val dir = directory ?: return
        val parsed = GatewayDirectory.parse(dir.raw())
        directoryStatus.text = if (parsed.entries.isEmpty()) {
            "لا يوجد دليل محفوظ بعد."
        } else {
            "محفوظ: ${parsed.entries.size} عنوان" + (if (parsed.errors.isNotEmpty()) " — ${parsed.errors.size} سطر غير صالح" else "")
        }
    }

    /**
     * Pull the gateway list a station publishes at GET /__directory (its own
     * entries plus the community-network catalogue) into the local directory.
     */
    private fun fetchDirectoryFromStation() {
        val manual = stationInput.text.toString().trim()
        val st = selectedStation ?: if (manual.isNotEmpty()) {
            val hp = manual.split(":")
            StationScanner.Station("manual", "manual", hp[0], hp.getOrNull(1)?.toIntOrNull() ?: 46656)
        } else null
        if (st == null) {
            Toast.makeText(this, "اختر محطة أولاً (أو أدخل host:46656)", Toast.LENGTH_SHORT).show()
            return
        }
        directoryStatus.text = "جارٍ جلب الدليل من ${st.host}…"
        Bg.run({
            val url = java.net.URL("http://${st.host}:46661/__directory")
            val conn = url.openConnection() as java.net.HttpURLConnection
            conn.connectTimeout = 3000
            conn.readTimeout = 4000
            val text = try {
                conn.inputStream.bufferedReader().use { it.readText() }
            } finally {
                conn.disconnect()
            }
            text
        }) { text ->
            val incoming = if (text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
                GatewayDirectory.parseJson(text)
            } else GatewayDirectory.parse(text).entries
            val dir = directory ?: return@run
            val merged = dir.load().toMutableList()
            var added = 0
            for (e in incoming) {
                if (merged.none { it.key == e.key }) {
                    merged.add(e)
                    added++
                }
            }
            dir.save(merged)
            directoryInput.setText(dir.raw())
            updateDirectoryStatus()
            Toast.makeText(this, "أُضيف $added عنوان من المحطة", Toast.LENGTH_SHORT).show()
        }
    }

    private fun startScanning() {
        if (mode != "user") return
        if (scanner == null) scanner = StationScanner(this)
        stationList.text = "جارٍ البحث عن محطات FREEWEB…"
        scanner?.start(object : StationScanner.Callback {
            override fun onStations(stations: List<StationScanner.Station>) {
                runOnUiThread {
                    if (mode != "user") return@runOnUiThread
                    if (stations.isEmpty()) {
                        stationList.text = "لم تُوجد محطات بعد — تأكد من الاتصال بـ Wi-Fi المحطة أو أدخل عنوانها يدوياً."
                    } else {
                        stationList.text = stations.joinToString("\n") { st ->
                            "● ${st.name} — ${st.host}:${st.port}"
                        }
                        // auto-select the first station found
                        if (selectedStation == null) {
                            selectedStation = stations[0]
                            vpnStatus.text = "محطة: ${stations[0].name} (${stations[0].host}:${stations[0].port}) — جاهز لتشغيل VPN"
                            vpnStatus.setTextColor(0xFF22C55E.toInt())
                        }
                    }
                }
            }

            override fun onError(message: String) {
                runOnUiThread { stationList.text = "تعذّر البحث: $message" }
            }
        })
    }

    private fun stopScanning() {
        scanner?.stop()
        scanner = null
    }

    private fun toggleVpn() {
        if (BecettiVpnService.running) {
            val stop = Intent(this, BecettiVpnService::class.java)
            stop.action = BecettiVpnService.ACTION_STOP
            startService(stop)
            vpnStatus.text = "جارٍ إيقاف VPN…"
            return
        }
        val st = selectedStation ?: run {
            // Use the field text, or the first discovered station
            val manual = stationInput.text.toString().trim()
            if (manual.isNotEmpty()) {
                val hp = manual.split(":")
                StationScanner.Station("manual", "manual", hp[0], hp.getOrNull(1)?.toIntOrNull() ?: 46656)
            } else {
                val list = scanner?.stationList() ?: emptyList()
                if (list.isNotEmpty()) list[0] else null
            }
        }
        if (st == null) {
            Toast.makeText(this, "لا توجد محطة معروفة — ابحث أو أدخل عنواناً", Toast.LENGTH_LONG).show()
            return
        }
        // Ask for VPN permission.
        val prepareIntent = VpnService.prepare(this)
        if (prepareIntent != null) {
            @Suppress("DEPRECATION")
            startActivityForResult(prepareIntent, REQ_VPN)
        } else {
            launchVpn(st)
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_VPN) {
            if (resultCode == RESULT_OK) {
                val st = selectedStation
                if (st != null) launchVpn(st)
            } else {
                vpnStatus.text = "تم رفض إذن VPN"
                vpnStatus.setTextColor(0xFFEF4444.toInt())
            }
        }
    }

    private fun launchVpn(st: StationScanner.Station) {
        val start = Intent(this, BecettiVpnService::class.java)
        start.action = BecettiVpnService.ACTION_START
        start.putExtra(BecettiVpnService.EXTRA_STATION_HOST, st.host)
        start.putExtra(BecettiVpnService.EXTRA_STATION_PORT, st.port)
        start.putExtra(BecettiVpnService.EXTRA_NAME, "freeweb-phone")
        start.putExtra(BecettiVpnService.EXTRA_ROLE, BecettiVpnService.ROLE_USER)
        start.putExtra(BecettiVpnService.EXTRA_PROFILE, satProfile)
        start.putExtra(BecettiVpnService.EXTRA_TRANSPORT, transportKind)
        start.putExtra(BecettiVpnService.EXTRA_DIRECTORY, directory?.raw() ?: "")
        if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(start) else startService(start)
        vpnStatus.text = "جارٍ تشغيل VPN والاتصال بالمحطة ${st.host}:${st.port}…"
        vpnStatus.setTextColor(0xFFFCD34D.toInt())
    }

    // -----------------------------------------------------------------------
    // NODE MODE: the phone becomes a mesh node
    // -----------------------------------------------------------------------

    private fun loadIdentityInfo() {
        Bg.run({
            val id = IdentityStore.loadOrCreate(this)
            id
        }) { id ->
            nodeIdentity = id
            nodeInfo.text = "معرّف العقدة (nodeId): ${id.nodeId}\nالاسم: phone-node"
        }
    }

    private fun startNodeMode() {
        if (node != null) {
            // Second press = stop the node (and release it from the in-app browser).
            val n = node
            node = null
            if (BecettiVpnService.currentNode === n) BecettiVpnService.currentNode = null
            Bg.run({ runCatching { n?.stop() } }) {
                nodeStatus.text = "توقفت العقدة"
                nodeStatus.setTextColor(0xFFFCD34D.toInt())
            }
            return
        }
        nodeStatus.text = "جارٍ تشغيل العقدة…"
        Bg.run({
            val id = nodeIdentity ?: IdentityStore.loadOrCreate(this)
            val n = FreewebNode(id, "phone-node", satProfile)
            n.start()
            n.onEvent = { ev, data ->
                runOnUiThread {
                    if (ev == "link_up") nodeStatus.text = "روابط: ${n.links.size} — متصل بـ ${data.toString().take(8)}"
                    if (ev == "link_down") nodeStatus.text = "روابط: ${n.links.size}"
                }
            }
            n
        }) { n ->
            node = n
            BecettiVpnService.currentNode = n
            nodeIdentity = null
            nodeStatus.text = "العقدة تعمل — nodeId: ${n.identity.nodeId.take(16)}…"
            nodeStatus.setTextColor(0xFF22C55E.toInt())
            nodeInfo.text = "nodeId: ${n.identity.nodeId}\nالروابط: 0\nالبوابات المكتشفة: 0\n\nأدخل عنوان peer (محطة/مرحّل) واضغط «اتصال»."
        }
    }

    private fun connectNode(host: String, port: Int) {
        val n = node ?: run {
            Toast.makeText(this, "شغّل العقدة أولاً", Toast.LENGTH_SHORT).show()
            return
        }
        nodeStatus.text = "جارٍ الاتصال بـ $host:$port ($transportKind)…"
        n.dial(host, port, transportKind, onReady = { peerId ->
            runOnUiThread {
                nodeStatus.text = "متصل بـ ${peerId.take(8)} — روابط: ${n.links.size}"
                nodeStatus.setTextColor(0xFF22C55E.toInt())
                BecettiVpnService.currentNode = n
            }
        }, onError = { err ->
            runOnUiThread {
                nodeStatus.text = "فشل الاتصال: ${err.message}"
                nodeStatus.setTextColor(0xFFEF4444.toInt())
            }
        })
    }

    // -----------------------------------------------------------------------
    // Lifecycle + polling
    // -----------------------------------------------------------------------

    override fun onResume() {
        super.onResume()
        polling = true
        pollLoop()
        if (mode == "user") startScanning()
    }

    override fun onPause() {
        super.onPause()
        polling = false
        stopScanning()
    }

    override fun onDestroy() {
        stopScanning()
        super.onDestroy()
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
        // VPN status
        vpnStatus.text = if (BecettiVpnService.running) {
            "VPN فعّال — ${BecettiVpnService.statusLine}"
        } else {
            "وضع المستخدم — VPN غير مشغّل"
        }
        vpnStatus.setTextColor(
            if (BecettiVpnService.running) 0xFF22C55E.toInt()
            else if (BecettiVpnService.lastError != null) 0xFFEF4444.toInt()
            else 0xFFFCD34D.toInt()
        )
        vpnStats.text = buildString {
            appendLine("بوابات في الشبكة: ${BecettiVpnService.gatewayCount}")
            appendLine("استعلامات DNS: ${BecettiVpnService.dnsCount}   أنفاق: ${BecettiVpnService.tunnelCount}")
            append("بيانات: ↑ ${human(BecettiVpnService.bytesUp)}  ↓ ${human(BecettiVpnService.bytesDown)}")
            if (BecettiVpnService.lastError != null) append("\nآخر خطأ: ${BecettiVpnService.lastError}")
        }

        // Node mode info
        val n = node
        if (n != null) {
            nodeInfo.text = buildString {
                appendLine("nodeId: ${n.identity.nodeId}")
                appendLine("الروابط: ${n.links.size}")
                appendLine("عقد في الشبكة: ${n.topology.nodeCount()}")
                append("بوابات مكتشفة: ${n.gatewayDescriptions().size}")
            }
        }

        // Legacy daemon status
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
                connectionState.text = "محرك FUNP الخارجي متصل"
                connectionState.setTextColor(0xFF22C55E.toInt())
                statusText.text = buildString {
                    appendLine("${st.name} (${st.nodeId.take(8)}…) · روابط ${st.linkCount} · عقد ${st.nodeCount} · بوابات ${st.gatewayCount}")
                    append("طلبات ناجحة: ${st.requestsOk} · RTT ${st.rttMs.toInt()} ms")
                }
                gatewaysText.text = if (snap.gateways.isEmpty()) "" else snap.gateways.joinToString("\n") { g ->
                    val mark = if (g.healthy) "●" else "○"
                    val lat = g.latencyMs?.let { " · ${it} ms" } ?: ""
                    "$mark ${g.name.ifEmpty { g.nodeId.take(8) }} · كلفة ${g.cost?.let { String.format("%.1f", it) } ?: "—"} · تحميل ${g.load}$lat"
                }
            } else {
                connectionState.text = "لا يوجد محرك خارجي (اختياري) — افتح «خيارات متقدمة» للتوصيل"
                connectionState.setTextColor(0xFF8EA3C4.toInt())
                statusText.text = ""
                gatewaysText.text = ""
            }
        }
    }

    private fun human(bytes: Long): String = when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> String.format("%.1f KB", bytes / 1024.0)
        else -> String.format("%.1f MB", bytes / (1024.0 * 1024.0))
    }

    private data class StatusSnapshot(val status: NodeStatus?, val gateways: List<GatewayInfo>, val error: String?)

    companion object {
        const val REQ_VPN = 4665
    }
}
