package internet.becetti.app

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Tiny background-execution helper (replaces kotlinx.coroutines so the app
 * builds with zero third-party dependencies: only the Android framework).
 *
 * A thrown exception in a worker is delivered to [onError] on the UI thread
 * instead of killing the process (an uncaught exception on any thread makes
 * Android show the "app has stopped" dialog).
 */
object Bg {
    private const val TAG = "Becetti"
    private val pool: ExecutorService = Executors.newCachedThreadPool { r ->
        Thread(r, "becetti-bg").apply { isDaemon = true }
    }
    private val main = Handler(Looper.getMainLooper())

    /** Run [work] on a worker thread, then deliver its result on the UI thread. */
    fun <T> run(work: () -> T, done: (T) -> Unit) {
        run(work, done) { t -> Log.e(TAG, "background task failed: ${t.message}", t) }
    }

    /** Run [work] on a worker thread; errors go to [onError] on the UI thread. */
    fun <T> run(work: () -> T, done: (T) -> Unit, onError: (Throwable) -> Unit) {
        pool.execute {
            try {
                val result = work()
                main.post { done(result) }
            } catch (t: Throwable) {
                main.post { onError(t) }
            }
        }
    }

    /** Fire-and-forget work on a worker thread (errors are logged, never crash). */
    fun run(work: () -> Unit) {
        pool.execute {
            try {
                work()
            } catch (t: Throwable) {
                Log.e(TAG, "background task failed: ${t.message}", t)
            }
        }
    }

    /** Post to the UI thread. */
    fun ui(block: () -> Unit) {
        main.post(block)
    }
}
