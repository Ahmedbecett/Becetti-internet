/**
 * Plain-JVM unit test for GatewayDirectory.parse / parseJson / format and
 * StationSwitcher auto-switch (the pure-Kotlin part of "internet from around
 * the world"). No Android device needed — run-tests.sh compiles the pure
 * sources with kotlinc and runs this on the JVM.
 */
import internet.becetti.app.GatewayDirectory
import internet.becetti.app.GatewayDirectory.Entry
import internet.becetti.app.StationSwitcher

private var passed = 0
private var failed = 0

private fun check(name: String, actual: Any?, expected: Any?) {
    if (actual == expected) {
        passed++; println("  ok   $name")
    } else {
        failed++; println("  FAIL $name\n       expected: $expected\n       actual:   $actual")
    }
}

private fun eq(name: String, cond: Boolean, detail: String = "") {
    if (cond) { passed++; println("  ok   $name") } else { failed++; println("  FAIL $name $detail") }
}

fun main() {
    println("== GatewayDirectory.parse ==")
    val text = """
        # FREEWEB directory v1
        home-gw | 192.168.1.10:46656 | بيت — ألياف
        uni     | uni.example.org
        sat-hub | line://sat.example.org:47002 | قمر
        ws://1.2.3.4:46656
        not a host!!
        home-gw | 192.168.1.10:46656 | duplicate
    """.trimIndent()
    val parsed = GatewayDirectory.parse(text)
    check("entries", parsed.entries.size, 4)
    check("errors", parsed.errors.size, 1)
    val e0 = parsed.entries[0]
    check("name", e0.name, "home-gw")
    check("host", e0.host, "192.168.1.10")
    check("port", e0.port, 46656)
    check("transport ws", e0.transport, "ws")
    check("note", e0.note, "بيت — ألياف")
    check("default port", parsed.entries[1].port, 46656)
    check("line transport", parsed.entries[2].transport, "line")
    check("ws:// host", parsed.entries[3].host, "1.2.3.4")

    check("empty text", GatewayDirectory.parse("").entries.size, 0)
    check("bad port", GatewayDirectory.parse("x | host:99999").entries.size, 0)
    check("bad host", GatewayDirectory.parse("x | bad host:1").entries.size, 0)
    check("path stripped", GatewayDirectory.parse("x | host.org:46656/abc").entries[0].host, "host.org")

    println("== format round-trip ==")
    val formatted = GatewayDirectory.format(parsed.entries)
    val re = GatewayDirectory.parse(formatted)
    check("round-trip entries", re.entries.size, parsed.entries.size)
    check("round-trip line kept", re.entries[2].transport, "line")
    eq("round-trip equal keys", re.entries.map { it.key } == parsed.entries.map { it.key })

    println("== parseJson (station /__directory) ==")
    val json = """{"directory":1,"entries":[
        {"name":"home-gw","host":"192.168.1.10","port":46656,"transport":"ws"},
        {"name":"sat-hub","host":"sat.example.org","port":47002,"transport":"line","note":"hub"}
    ]}"""
    val fromJson = GatewayDirectory.parseJson(json)
    check("json entries", fromJson.size, 2)
    check("json host", fromJson[0].host, "192.168.1.10")
    check("json line", fromJson[1].transport, "line")
    check("json bad", GatewayDirectory.parseJson("{nope").size, 0)

    println("== StationSwitcher.connect: tries down entries until one answers ==")
    val a = Entry("a", "10.0.0.1", 46656, "ws")
    val b = Entry("b", "10.0.0.2", 46656, "ws")
    val c = Entry("c", "10.0.0.3", 46656, "ws")
    val attempts = ArrayList<String>()
    var connected: Entry? = null
    var exhausted = false

    val sw = StationSwitcher({ e, cb ->
        attempts.add(e.name)
        cb(e.name == "c") // only c answers
    })
    sw.setEntries(listOf(a, b, c))
    sw.connect(object : StationSwitcher.Listener {
        override fun onAttempt(entry: GatewayDirectory.Entry, attempt: Int, total: Int) {}
        override fun onConnected(entry: Entry) { connected = entry }
        override fun onExhausted(tried: List<GatewayDirectory.Entry>) { exhausted = true }
    })
    check("attempt order", attempts.joinToString(","), "a,b,c")
    check("connected to", connected?.name, "c")
    eq("not exhausted", !exhausted)

    println("== StationSwitcher.onLinkDown: rotates to the next entries ==")
    val attempts2 = ArrayList<String>()
    val sw2 = StationSwitcher({ e, cb -> attempts2.add(e.name); cb(e.name == "a" || e.name == "b") }, )
    sw2.setEntries(listOf(a, b, c))
    var cur2: Entry? = null
    val lis2 = object : StationSwitcher.Listener {
        override fun onAttempt(entry: Entry, attempt: Int, total: Int) {}
        override fun onConnected(entry: Entry) { cur2 = entry }
        override fun onExhausted(tried: List<Entry>) {}
    }
    sw2.connect(lis2)
    check("connected initial", cur2?.name, "a")
    // a dies -> rotate: b, c, a -> b answers
    attempts2.clear()
    sw2.onLinkDown(lis2)
    check("after link_down", cur2?.name, "b")
    check("rotation order", attempts2.joinToString(","), "b")

    val sw3 = StationSwitcher({ _, cb -> cb(false) })
    sw3.setEntries(listOf(a, b))
    var exhausted3 = false
    sw3.connect(object : StationSwitcher.Listener {
        override fun onAttempt(entry: Entry, attempt: Int, total: Int) {}
        override fun onConnected(entry: Entry) {}
        override fun onExhausted(tried: List<Entry>) { exhausted3 = tried.size == 2 }
    })
    eq("exhausted after trying all", exhausted3)

    println("\npassed=$passed failed=$failed")
    if (failed > 0) kotlin.system.exitProcess(1)
}
