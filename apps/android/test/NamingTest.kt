/**
 * Plain-JVM unit test for BecettiNames (no Android device, no JUnit).
 * Run: apps/android/test/run-tests.sh   (uses kotlinc + java, JDK 17+)
 */
import internet.becetti.app.BecettiNames

private var passed = 0
private var failed = 0

private fun check(name: String, actual: Any?, expected: Any?) {
    if (actual == expected) {
        passed++
        println("  ok   $name")
    } else {
        failed++
        println("  FAIL $name\n       expected: $expected\n       actual:   $actual")
    }
}

fun main() {
    println("== BecettiNames.isBecettiName ==")
    // in-mesh
    check("bare label", BecettiNames.isBecettiName("welcome"), true)
    check("bns name", BecettiNames.isBecettiName("welcome.becetti"), true)
    check("bns + path", BecettiNames.isBecettiName("welcome.becetti/about.html"), true)
    check("becetti scheme", BecettiNames.isBecettiName("becetti://welcome.becetti/about"), true)
    check("webview http form", BecettiNames.isBecettiName("http://welcome.becetti/about.html"), true)
    check("freeweb tld", BecettiNames.isBecettiName("site.freeweb"), true)
    check("bns tld", BecettiNames.isBecettiName("x.bns"), true)
    check("upper", BecettiNames.isBecettiName("Welcome.BECETTI"), true)
    check("port", BecettiNames.isBecettiName("welcome.becetti:80/x"), true)

    // public internet (must NOT be treated as in-mesh)
    check("example.com", BecettiNames.isBecettiName("example.com"), false)
    check("https example.com", BecettiNames.isBecettiName("https://example.com/"), false)
    check("http ip", BecettiNames.isBecettiName("http://1.1.1.1/"), false)
    check("http bare host", BecettiNames.isBecettiName("http://welcome/"), false)
    check("three labels", BecettiNames.isBecettiName("a.becetti.com"), false)
    check("unknown tld", BecettiNames.isBecettiName("foo.org"), false)
    check("empty", BecettiNames.isBecettiName(""), false)
    check("space", BecettiNames.isBecettiName("  "), false)

    println("== BecettiNames.parseBecetti ==")
    check("bare -> /", BecettiNames.parseBecetti("welcome"), "welcome.becetti" to "/")
    check("name + path", BecettiNames.parseBecetti("welcome.becetti/about.html"), "welcome.becetti" to "/about.html")
    check("becetti://", BecettiNames.parseBecetti("becetti://welcome.becetti/about"), "welcome.becetti" to "/about")
    check("webview form", BecettiNames.parseBecetti("http://welcome.becetti/about.html"), "welcome.becetti" to "/about.html")
    check("query -> /", BecettiNames.parseBecetti("welcome.becetti?x=1"), "welcome.becetti" to "/?x=1")
    check("upper name", BecettiNames.parseBecetti("WELCOME.BECETTI/"), "welcome.becetti" to "/")

    println()
    println("passed=$passed failed=$failed")
    if (failed > 0) kotlin.system.exitProcess(1)
}
