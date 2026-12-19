package internet.becetti.app

import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.ListView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

class PeersActivity : AppCompatActivity() {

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
            lifecycleScope.launch {
                val ok = try {
                    api.addPeer(address)
                } catch (e: Exception) {
                    false
                }
                if (ok) {
                    addressInput.setText("")
                    refresh()
                } else {
                    Toast.makeText(this@PeersActivity, "فشل إضافة العقدة", Toast.LENGTH_SHORT).show()
                }
            }
        }

        listView.setOnItemLongClickListener { _, _, position, _ ->
            val address = addresses.getOrNull(position) ?: return@setOnItemLongClickListener true
            lifecycleScope.launch {
                try {
                    api.removePeer(address)
                } catch (_: Exception) {
                }
                refresh()
            }
            true
        }
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun refresh() {
        lifecycleScope.launch {
            try {
                val peers = api.peers()
                items.clear()
                addresses.clear()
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
                adapter.notifyDataSetChanged()
            } catch (e: Exception) {
                items.clear()
                items.add("تعذّر الاتصال بالمحرك المحلي: ${e.message}")
                adapter.notifyDataSetChanged()
            }
        }
    }
}
