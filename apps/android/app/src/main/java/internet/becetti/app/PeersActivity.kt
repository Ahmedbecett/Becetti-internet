package internet.becetti.app

import android.app.Activity
import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.ListView
import android.widget.Toast

/** Peer management: add/remove FUNP node addresses (host:port). Framework-only. */
class PeersActivity : Activity() {

    private lateinit var api: BecettiApi
    private lateinit var listView: ListView
    private lateinit var addressInput: EditText
    private val items = ArrayList<String>()
    private val addresses = ArrayList<String>()
    private lateinit var adapter: ArrayAdapter<String>

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_peers)
        api = BecettiApi(Settings(this).apiBase)

        listView = findViewById(R.id.peersList)
        addressInput = findViewById(R.id.peerAddressInput)
        adapter = ArrayAdapter(this, android.R.layout.simple_list_item_1, items)
        listView.adapter = adapter

        findViewById<Button>(R.id.addPeerButton).setOnClickListener {
            val address = addressInput.text.toString().trim()
            if (address.isEmpty()) return@setOnClickListener
            Bg.run({ runCatching { api.addPeer(address) }.getOrElse { false } }) { ok ->
                if (ok) {
                    addressInput.setText("")
                    refresh()
                } else {
                    Toast.makeText(this, "فشل إضافة العقدة", Toast.LENGTH_SHORT).show()
                }
            }
        }

        listView.setOnItemLongClickListener { _, _, position, _ ->
            val address = addresses.getOrNull(position) ?: return@setOnItemLongClickListener true
            Bg.run({ runCatching { api.removePeer(address) } }) { refresh() }
            true
        }
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun refresh() {
        Bg.run({ runCatching { api.peers() }.getOrElse { null } }) { peers ->
            items.clear()
            addresses.clear()
            if (peers == null) {
                items.add("تعذّر الاتصال بالمحرك المحلي.")
            } else {
                for (p in peers) {
                    val state = when {
                        p.connected -> "متصل"
                        p.failures > 0 -> "فشل ${p.failures}"
                        else -> "غير متصل"
                    }
                    items.add("${p.address} — $state")
                    addresses.add(p.address)
                }
                if (items.isEmpty()) items.add("لا توجد عقد مُضافة. أضف عنوان host:port لعقدة FUNP.")
            }
            adapter.notifyDataSetChanged()
        }
    }
}
